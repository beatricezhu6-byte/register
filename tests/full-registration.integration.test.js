const assert = require('node:assert/strict');
const test = require('node:test');

test('local registration harness covers allocation, delayed OTP, form submission, persistence, and cleanup', async () => {
    let runLocalRegistrationHarness;
    try {
        ({ runLocalRegistrationHarness } = require('../src/testing/fullRegistrationHarness'));
    } catch (_) {
        // The first TDD run intentionally reaches this assertion before the harness exists.
    }

    assert.equal(typeof runLocalRegistrationHarness, 'function', 'local integration harness is not implemented');

    const report = await runLocalRegistrationHarness();

    assert.equal(report.networkScope, 'localhost-only');
    assert.equal(report.mailbox.address, 'integration-user@local.test');
    assert.equal(report.mailbox.pollCount, 3);
    assert.equal(report.otp, '654321');
    assert.deepEqual(report.form, {
        email: 'integration-user@local.test',
        password: 'Local-Test-Password-42!',
        otp: '654321',
        submitted: true,
    });
    assert.equal(report.persistedTask.step, 'profile_done');
    assert.equal(report.persistedTask.status, 'success');
    assert.equal(report.mailbox.markedSold, true);
    assert.equal(report.cleanup.browserClosed, true);
    assert.equal(report.cleanup.serverClosed, true);
    assert.equal(report.cleanup.staleTaskStatus, 'interrupted');
    assert.deepEqual(report.cleanup.releasedEmails, ['stale-user@local.test']);
});

