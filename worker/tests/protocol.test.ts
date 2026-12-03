import {describe, it, expect} from 'vitest';
import vector from './fixtures/dispatch-v2.json';
import {derive, hex, issue, unseal, sign, sha, wrap, unwrap} from '../src/shared/crypto';
import {matchesIp, subnet, clientInfo} from '../src/shared/network';

describe('与 Rust ring 共享的逐字节向量', () => {
  it('派生隔离的能力与心跳密钥，并产生相同密文及签名', async () => {
    const secret = vector.node_secret,
      claim = JSON.parse(vector.plaintext);
    expect(hex(await derive(secret, 'stream-cap:n1'))).toBe(vector.cap_key_hex);
    expect(hex(await derive(secret, 'control-hmac:n1'))).toBe(vector.ctrl_key_hex);
    expect(await issue(secret, claim, Uint8Array.from(Buffer.from(vector.nonce_hex, 'hex')))).toBe(
      vector.token,
    );
    expect(await unseal(secret, 'n1', vector.token)).toEqual(claim);
    expect(await sha(vector.body)).toBe(vector.body_sha256);
    expect(
      await sign(
        secret,
        'control-hmac:n1',
        [vector.ts, vector.nonce, vector.body_sha256].join('\n'),
      ),
    ).toBe(vector.sig);
  });
  it('拒绝错节点、损坏的认证标签和复制到其他行的节点密文', async () => {
    await expect(unseal(vector.node_secret, 'n2', vector.token)).rejects.toThrow();
    await expect(
      unseal(vector.node_secret, 'n1', vector.token.slice(0, 20) + 'A' + vector.token.slice(21)),
    ).rejects.toThrow();
    const cipher = await wrap(vector.node_secret, 'n1', 'node-secret');
    expect(await unwrap(vector.node_secret, 'n1', cipher)).toBe('node-secret');
    await expect(unwrap(vector.node_secret, 'n2', cipher)).rejects.toThrow();
  });
});
it.each([
  ['203.0.113.2', 'subnet', '203.0.113.0/24'],
  ['203.0.113.2', 'strict', '203.0.113.2/32'],
  ['2001:db8:ac:1::ab', 'subnet', '2001:db8:ac::/48'],
  ['2001:db8::2', 'strict', '2001:db8::2/128'],
] as const)('计算并匹配 %s 的 %s 网段', (ip, mode, network) => {
  expect(subnet(ip, mode)).toBe(network);
  expect(matchesIp(ip, network)).toBe(true);
  expect(matchesIp('2001:db8:b::2', network)).toBe(false);
});
it('解析 MediaBrowser 请求头、查询参数和 UA', () => {
  const req = new Request('https://watch.example.com/?X-Emby-Version=8&api_key=key', {
    headers: {
      Authorization: 'MediaBrowser Client="Infuse", DeviceId="ipad", Device="平板"'.replace(
        '平板',
        'tablet',
      ),
      'User-Agent': 'Infuse/8',
    },
  });
  expect(clientInfo(req)).toMatchObject({
    device_id: 'ipad',
    client_name: 'Infuse',
    ua: 'infuse',
    version: '8',
    token: 'key',
  });
});
