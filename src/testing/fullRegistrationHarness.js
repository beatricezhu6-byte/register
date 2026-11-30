const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const puppeteer = require('puppeteer-core');

const { MailProvider } = require('../mailProvider');
const { runSettleLoop } = require('../mailProviders/settleLoop');
const { looksLikeOpenaiEmail } = require('../mailProviders/otpUtils');
const { BrowserService } = require('../browserService');

const MAILBOX = 'integration-user@local.test';
const PASSWORD = 'Local-Test-Password-42!';
const OTP = '654321';

function findChrome() {
    const candidates = [
        process.env.CHROME_PATH,
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    ].filter(Boolean);
    const executable = candidates.find(candidate => fs.existsSync(candidate));
    if (!executable) throw new Error('Chrome is required for the local integration harness');
    return executable;
}

function sendJson(response, status, body) {
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify(body));
}

async function readJson(request) {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    return raw ? JSON.parse(raw) : {};
}

async function startLocalFixture() {
    const state = { pollCount: 0, markedSold: false };
    const server = http.createServer(async (request, response) => {
        const url = new URL(request.url, 'http://127.0.0.1');

        if (request.method === 'POST' && url.pathname === '/api/login') {
            const body = await readJson(request);
            const valid = body.email === 'admin@local.test' && body.password === 'local-only-secret';
            return sendJson(response, valid ? 200 : 401, valid
                ? { ok: true, token: 'local-token', email: body.email, role: 'admin' }
                : { ok: false, error: 'invalid local credentials' });
        }
        if (request.method === 'GET' && url.pathname === '/api/admin/accounts') {
            return sendJson(response, 200, {
                ok: true,
                accounts: [{ email: MAILBOX, enabled: 1, sold_at: null, mark_sold: 0 }],
            });
        }
        if (request.method === 'GET' && url.pathname === '/api/messages') {
            state.pollCount += 1;
            const messages = state.pollCount < 3 ? [] : [{
                subject: `Your verification code is ${OTP}`,
                text: `Use verification code ${OTP} to continue.`,
                sendEmail: 'noreply@openai.local.test',
                date: new Date().toISOString(),
                code: OTP,
            }];
            return sendJson(response, 200, { ok: true, messages });
        }
        if (request.method === 'POST' && url.pathname === '/api/admin/accounts/action') {
            const body = await readJson(request);
            state.markedSold = body.action === 'mark' && body.email === MAILBOX
                && body.field === 'sold' && body.value === 1;
            return sendJson(response, 200, { ok: state.markedSold });
        }
        if (request.method === 'GET' && url.pathname === '/register') {
            response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
            return response.end(`<!doctype html><html><body>
                <form id="registration-form">
                    <input id="email" name="email" type="email" />
                    <input id="password" name="password" type="password" />
                    <input id="otp" name="otp" inputmode="numeric" maxlength="6" />
                    <button type="submit">Create local account</button>
                </form>
                <div id="result"></div>
                <script>
                    document.querySelector('#registration-form').addEventListener('submit', event => {
                        event.preventDefault();
                        const form = event.currentTarget;
                        window.__registration = {
                            email: form.email.value,
                            password: form.password.value,
                            otp: form.otp.value,
                            submitted: true
                        };
                        document.querySelector('#result').textContent = 'Registration complete';
                    });
                </script>
            </body></html>`);
        }
        sendJson(response, 404, { ok: false, error: 'not found' });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return { server, state, origin: `http://127.0.0.1:${server.address().port}` };
}

async function runLocalRegistrationHarness() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-register-integration-'));
    process.env.GPT_REGISTER_DATA_DIR = dataDir;
    const taskStore = require('../tasks/taskStore');
    const { getDb } = require('../store/db');
    const fixture = await startLocalFixture();
    let browser = null;
    let browserClosed = false;
    let serverClosed = false;

    try {
        const mail = new MailProvider({
            provider: 'opcinbox',
            baseUrl: fixture.origin,
            adminEmail: 'admin@local.test',
            adminPassword: 'local-only-secret',
        });
        const allocation = await mail.createAddress();
        const task = taskStore.createTask('local-integration', 1, { networkScope: 'localhost-only' });
        taskStore.step(task.taskId, 'email_claimed', { email: allocation.address, emailSource: 'opcinbox-local' });
        taskStore.step(task.taskId, 'email_submitted');
        taskStore.step(task.taskId, 'otp_page');

        const otp = await runSettleLoop(
            () => mail.getMailsByAddress(allocation.address),
            {
                max_wait: 2,
                poll_interval: 0.02,
                settle_seconds: 0,
                after_ts: Date.now() / 1000,
                brandFilter: looksLikeOpenaiEmail,
            }
        );
        taskStore.step(task.taskId, 'otp_submitted');

        browser = await puppeteer.launch({
            executablePath: findChrome(),
            headless: true,
            args: [
                '--no-first-run',
                '--disable-background-networking',
                '--disable-component-update',
                '--disable-default-apps',
                '--disable-sync',
            ],
        });
        const page = await browser.newPage();
        const browserService = new BrowserService(null, { locale: 'en-US', timezone: 'UTC' });
        browserService.browser = browser;
        browserService.page = page;
        await page.goto(`${fixture.origin}/register`, { waitUntil: 'domcontentloaded' });
        await page.type('#email', allocation.address);
        await browserService.fillPasswordInput('#password', PASSWORD, 'registration.password', '[LocalHarness]');
        await page.type('#otp', otp);
        await page.click('button[type="submit"]');
        await page.waitForFunction(() => window.__registration?.submitted === true);
        const form = await page.evaluate(() => window.__registration);

        taskStore.step(task.taskId, 'profile_done');
        await mail.markOpcSold(allocation.address);
        taskStore.finish(task.taskId, 'success', 'local integration completed');

        const stale = taskStore.createTask('local-integration-cleanup', 2);
        taskStore.step(stale.taskId, 'email_claimed', {
            email: 'stale-user@local.test',
            emailSource: 'opcinbox-local',
        });
        getDb().prepare("UPDATE tasks SET heartbeat='2000-01-01T00:00:00.000Z' WHERE task_id=?").run(stale.taskId);
        const releasedEmails = [];
        taskStore.reconcile({
            staleSeconds: 1,
            releaseEmailFn: email => releasedEmails.push(email),
        });

        await browser.close();
        browser = null;
        browserClosed = true;
        await new Promise((resolve, reject) => fixture.server.close(error => error ? reject(error) : resolve()));
        serverClosed = true;

        return {
            networkScope: 'localhost-only',
            mailbox: {
                address: allocation.address,
                pollCount: fixture.state.pollCount,
                markedSold: fixture.state.markedSold,
            },
            otp,
            form,
            persistedTask: taskStore.get(task.taskId),
            cleanup: {
                browserClosed,
                serverClosed,
                staleTaskStatus: taskStore.get(stale.taskId).status,
                releasedEmails,
            },
        };
    } finally {
        if (browser) await browser.close().catch(() => {});
        if (fixture.server.listening) {
            await new Promise(resolve => fixture.server.close(() => resolve()));
        }
    }
}

module.exports = { runLocalRegistrationHarness };

