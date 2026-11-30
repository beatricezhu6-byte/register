/* 一次性验证：代理轮换器解析订阅 + 切换节点 + 记录切换后节点名 */
const { ProxyRotator, getCurrentNode } = require('../src/proxyRotator');
const config = require('../src/config');

(async () => {
    const rotator = ProxyRotator.fromConfig(config);
    if (!rotator) {
        console.log('ROTATOR_DISABLED');
        process.exit(1);
    }
    console.log('NODES=' + rotator.nodes.length);
    console.log('NODE_LIST=' + JSON.stringify(rotator.nodes));
    await rotator.syncCursor();
    const before = await getCurrentNode(rotator.group);
    console.log('BEFORE=' + before);
    const r1 = await rotator.rotate();
    console.log('ROTATE1=' + JSON.stringify(r1));
    const after = await getCurrentNode(rotator.group);
    console.log('AFTER=' + after);
    const r2 = await rotator.rotate();
    console.log('ROTATE2=' + JSON.stringify(r2));
    const after2 = await getCurrentNode(rotator.group);
    console.log('AFTER2=' + after2);
})().catch(e => { console.error('TEST_FAIL: ' + e.message); process.exit(1); });
