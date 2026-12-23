'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  clientLevels,
  hasClassicApiInbound,
  inboundUserEntries,
  inspectClients,
  patchConfig,
  stripJsonComments
} = require('../bin/patch-xray-config.js');

test('patcher enables user stats for every configured client level', () => {
  const cfg = {
    inbounds: [{
      tag: 'in',
      settings: {
        clients: [
          { email: 'level-zero@example.invalid' },
          { email: 'level-one@example.invalid', level: 1 },
          { email: 'level-three@example.invalid', level: 3 }
        ]
      }
    }],
    policy: { levels: { 0: { handshake: 4 } } }
  };

  assert.deepEqual(clientLevels(cfg), [0, 1, 3]);
  patchConfig(cfg, '127.0.0.1:10085');
  for (const level of ['0', '1', '3']) {
    assert.equal(cfg.policy.levels[level].statsUserUplink, true);
    assert.equal(cfg.policy.levels[level].statsUserDownlink, true);
  }
  assert.equal(cfg.policy.levels['0'].handshake, 4);
});

test('patcher supports v26.12.22 settings.users across protocols and VMess default.level', () => {
  const cfg = {
    inbounds: [
      {
        tag: 'vless-in',
        protocol: 'vless',
        settings: {
          users: [
            { id: '00000000-0000-0000-0000-000000000001', email: 'alice@example.invalid', level: 1 },
            { id: '00000000-0000-0000-0000-000000000002' }
          ]
        }
      },
      {
        tag: 'vmess-in',
        protocol: 'vmess',
        settings: {
          default: { level: 2 },
          users: [
            { id: '00000000-0000-0000-0000-000000000003', email: 'bob@example.invalid' }
          ]
        }
      },
      {
        tag: 'trojan-in',
        protocol: 'trojan',
        settings: {
          users: [
            { password: 'pw', email: 'alice@example.invalid', level: 4 }
          ]
        }
      },
      {
        tag: 'hy2-in',
        protocol: 'hysteria',
        settings: {
          version: 2,
          users: [
            { auth: 'tok', email: 'hy@example.invalid', level: 5 }
          ]
        }
      },
      {
        tag: 'masque-in',
        protocol: 'masque',
        settings: {
          users: [
            { pass: 'pw', email: 'mq@example.invalid', level: 6 }
          ]
        }
      }
    ]
  };

  assert.deepEqual(clientLevels(cfg), [0, 1, 2, 4, 5, 6]);
  assert.deepEqual(inspectClients(cfg), {
    missing: ['vless-in#1'],
    duplicates: ['alice@example.invalid (vless-in, trojan-in)']
  });
  patchConfig(cfg, '127.0.0.1:10085');
  for (const level of ['0', '1', '2', '4', '5', '6']) {
    assert.equal(cfg.policy.levels[level].statsUserUplink, true);
    assert.equal(cfg.policy.levels[level].statsUserDownlink, true);
  }
});

test('clients overrides users when both are present, matching Xray-core precedence', () => {
  const inbound = {
    tag: 'vless-both',
    protocol: 'vless',
    settings: {
      users: [{ email: 'ignored@example.invalid', level: 9 }],
      clients: [{ email: 'active@example.invalid', level: 2 }]
    }
  };
  assert.deepEqual(inboundUserEntries(inbound), [
    { email: 'active@example.invalid', level: 2, index: 0, source: 'clients' }
  ]);
  assert.deepEqual(clientLevels({ inbounds: [inbound] }), [0, 2]);
});

test('wireguard peers, shadowsocks single/multi-user, and http/socks/mixed users are supported', () => {
  const cfg = {
    inbounds: [
      {
        tag: 'wg-in',
        protocol: 'wireguard',
        settings: {
          peers: [
            { publicKey: 'k1', email: 'wg-a@example.invalid', level: 3 },
            { publicKey: 'k2' }
          ]
        }
      },
      {
        tag: 'ss-single',
        protocol: 'shadowsocks',
        settings: {
          method: '2022-blake3-aes-128-gcm',
          password: 'secret',
          email: 'ss-one@example.invalid',
          level: 4
        }
      },
      {
        tag: 'ss-multi',
        protocol: 'shadowsocks',
        settings: {
          method: '2022-blake3-aes-128-gcm',
          password: 'server-secret',
          users: [
            { password: 'u1', email: 'ss-a@example.invalid', level: 5 }
          ]
        }
      },
      {
        tag: 'http-in',
        protocol: 'http',
        settings: {
          userLevel: 7,
          users: [{ user: 'http-u', pass: 'p' }]
        }
      },
      {
        tag: 'socks-in',
        protocol: 'socks',
        settings: {
          userLevel: 8,
          users: [{ user: 'ignored', pass: 'p' }],
          accounts: [{ user: 'socks-u', pass: 'p' }]
        }
      },
      {
        tag: 'mixed-in',
        protocol: 'mixed',
        settings: {
          userLevel: 9,
          users: [{ user: 'mixed-u', pass: 'p' }]
        }
      }
    ]
  };

  assert.deepEqual(clientLevels(cfg), [0, 3, 4, 5, 7, 8, 9]);
  assert.deepEqual(inspectClients(cfg), {
    missing: ['wg-in#1'],
    duplicates: []
  });
  assert.deepEqual(inboundUserEntries(cfg.inbounds[4]), [
    { email: 'socks-u', level: 8, index: 0, source: 'accounts' }
  ]);
  assert.deepEqual(inboundUserEntries(cfg.inbounds[1]), [
    { email: 'ss-one@example.invalid', level: 4, index: 0, source: 'settings' }
  ]);
});

test('patchConfig detects classic tunnel/dokodemo API inbound and avoids port conflict', () => {
  const cfg = {
    api: { tag: 'my-api', services: ['HandlerService'] },
    inbounds: [
      {
        tag: 'my-api',
        protocol: 'tunnel',
        listen: '127.0.0.1',
        port: 10085,
        settings: { rewriteAddress: '127.0.0.1' }
      },
      {
        tag: 'vless-in',
        protocol: 'vless',
        settings: { users: [{ email: 'u@example.invalid', level: 1 }] }
      }
    ],
    routing: {
      rules: [{ inboundTag: ['my-api'], outboundTag: 'my-api' }]
    }
  };

  assert.equal(hasClassicApiInbound(cfg, 'my-api', '127.0.0.1:10085'), true);
  assert.equal(hasClassicApiInbound(cfg, 'my-api', '127.0.0.1:10086'), false);
  patchConfig(cfg, '127.0.0.1:10085');
  assert.equal(cfg.api.listen, undefined);
  assert.deepEqual(cfg.api.services, ['HandlerService', 'StatsService']);
  assert.deepEqual(cfg.stats, {});
  assert.equal(cfg.policy.levels['1'].statsUserUplink, true);
  assert.equal(cfg.policy.system.statsOutboundDownlink, true);

  assert.deepEqual(inspectClients(cfg), { missing: [], duplicates: [] });
});

test('stripJsonComments strips //, /* */, and # comments without touching strings', () => {
  const raw = `{
    # hash comment
    "url": "https://example.invalid/a#frag", // line comment
    /* block
       comment */
    "note": "not /* a */ # comment"
  }`;
  assert.deepEqual(JSON.parse(stripJsonComments(raw)), {
    url: 'https://example.invalid/a#frag',
    note: 'not /* a */ # comment'
  });
});
