// Власний CA й сертифікат сервера для режиму LAN: X.509 v3 у DER, перевірка підпису й адрес, справжнє TLS-з’єднання.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { X509Certificate, createPublicKey } from 'node:crypto';
import { createServer, request } from 'node:https';
import type { AddressInfo } from 'node:net';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCa, createServerCert, serverCertUsable } from '../src/http/selfsigned.js';

const hosts = { ips: ['127.0.0.1', '192.168.1.23'], dns: ['localhost'] };

test('CA: самопідписаний, CA:TRUE; сертифікат сервера підписаний CA, з адресами в SAN і строком ≤ 397 днів', () => {
  const ca = createCa();
  const caCert = new X509Certificate(ca.certPem);
  assert.equal(caCert.ca, true);
  assert.ok(caCert.verify(createPublicKey(ca.keyPem)));
  const srv = createServerCert(ca, hosts);
  const cert = new X509Certificate(srv.certPem);
  assert.equal(cert.ca, false);
  assert.ok(cert.verify(caCert.publicKey));
  assert.ok(cert.checkIssued(caCert));
  assert.equal(cert.checkIP('192.168.1.23'), '192.168.1.23');
  assert.equal(cert.checkIP('127.0.0.1'), '127.0.0.1');
  assert.equal(cert.checkHost('localhost'), 'localhost');
  assert.equal(cert.checkIP('10.0.0.1'), undefined);
  assert.match(cert.subjectAltName ?? '', /IP Address:192\.168\.1\.23/);
  const days = (new Date(cert.validTo).getTime() - new Date(cert.validFrom).getTime()) / 86400_000;
  assert.ok(days <= 398, String(days));
  assert.ok(serverCertUsable(ca, srv, hosts));
  assert.equal(serverCertUsable(ca, srv, { ips: ['10.1.1.1'], dns: [] }), false, 'нова адреса — потрібен новий сертифікат');
  assert.equal(serverCertUsable(createCa(), srv, hosts), false, 'інший CA');
});

test('openssl визнає ланцюжок (якщо openssl є на комп’ютері)', (t) => {
  if (spawnSync('openssl', ['version']).status !== 0) return t.skip('openssl недоступний');
  const dir = mkdtempSync(path.join(tmpdir(), 'rodiva-tls-'));
  try {
    const ca = createCa();
    const srv = createServerCert(ca, hosts);
    writeFileSync(path.join(dir, 'ca.crt'), ca.certPem);
    writeFileSync(path.join(dir, 'srv.crt'), srv.certPem);
    const v = spawnSync('openssl', ['verify', '-CAfile', path.join(dir, 'ca.crt'), '-purpose', 'sslserver', path.join(dir, 'srv.crt')], { encoding: 'utf8' });
    assert.equal(v.status, 0, v.stderr + v.stdout);
    assert.match(v.stdout, /OK/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Name Constraints: CA RODIVA засвідчує лише адреси локальної мережі, не сторонні сайти', (t) => {
  if (spawnSync('openssl', ['version']).status !== 0) return t.skip('openssl недоступний');
  const dir = mkdtempSync(path.join(tmpdir(), 'rodiva-nc-'));
  try {
    const ca = createCa('RODIVA test CA', ['203.0.113.7']);
    writeFileSync(path.join(dir, 'ca.crt'), ca.certPem);
    const verify = (h: { ips: string[]; dns: string[] }) => {
      writeFileSync(path.join(dir, 'srv.crt'), createServerCert(ca, h).certPem);
      return spawnSync('openssl', ['verify', '-CAfile', path.join(dir, 'ca.crt'), '-purpose', 'sslserver', path.join(dir, 'srv.crt')], { encoding: 'utf8' });
    };
    // локальна мережа, localhost, *.local і явно названа адреса установки — так
    for (const h of [hosts, { ips: ['10.20.30.40'], dns: [] }, { ips: ['172.20.1.1'], dns: ['rodiva.local'] }, { ips: ['203.0.113.7'], dns: [] }]) {
      const v = verify(h);
      assert.equal(v.status, 0, `${JSON.stringify(h)}: ${v.stdout}${v.stderr}`);
    }
    // сторонній сайт чи публічна адреса — ні, навіть підписані ключем CA RODIVA
    for (const h of [{ ips: [], dns: ['bank.example.com'] }, { ips: ['8.8.8.8'], dns: [] }, { ips: ['192.168.1.5'], dns: ['mail.google.com'] }]) {
      const v = verify(h);
      assert.notEqual(v.status, 0, `${JSON.stringify(h)} мав бути відхилений`);
      assert.match(v.stdout + v.stderr, /name constraint|permitted subtree/i);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('TLS: клієнт, що довіряє CA RODIVA, з’єднується за IP; без CA — відмова', async () => {
  const ca = createCa();
  const srv = createServerCert(ca, hosts);
  const server = createServer({ cert: srv.certPem, key: srv.keyPem }, (_req, res) => res.end('ok'));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  const get = (opts: Record<string, unknown>) =>
    new Promise<string>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path: '/', ...opts }, (res) => {
        let body = '';
        res.on('data', (d) => (body += d));
        res.on('end', () => resolve(body));
      });
      req.on('error', reject);
      req.end();
    });
  try {
    assert.equal(await get({ ca: ca.certPem }), 'ok');
    await assert.rejects(get({}), /self[- ]signed|unable to (get|verify)/i);
  } finally {
    server.close();
  }
});

test('режим LAN: http з мережі — сторінка «RODIVA на телефоні», з цього комп’ютера — звичайний застосунок; сертифікат CA — у DER', async () => {
  const { config } = await import('../src/config.js');
  const { handleLan } = await import('../src/http/lan.js');
  const dir = mkdtempSync(path.join(tmpdir(), 'rodiva-lan-'));
  const saved = { ...config };
  try {
    const ca = createCa();
    writeFileSync(path.join(dir, 'ca.crt'), ca.certPem);
    Object.assign(config, { tlsPort: 8443, tlsCertFile: path.join(dir, 's.crt'), tlsKeyFile: path.join(dir, 's.key'), tlsCaFile: path.join(dir, 'ca.crt') });
    const fake = (remoteAddress: string, encrypted = false) => {
      const out: { status?: number; headers: Record<string, unknown>; body?: Buffer | string } = { headers: {} };
      const res = {
        setHeader: (k: string, v: unknown) => (out.headers[k.toLowerCase()] = v),
        writeHead(status: number, h: Record<string, unknown> = {}) {
          out.status = status;
          for (const [k, v] of Object.entries(h)) out.headers[k.toLowerCase()] = v;
          return res;
        },
        end(b?: Buffer | string) {
          out.body = b;
          return res;
        }
      };
      const req = { headers: { host: '192.168.1.23:8080' }, socket: { remoteAddress, encrypted } };
      return { req: req as never, res: res as never, out };
    };
    const phone = fake('192.168.1.50');
    assert.equal(handleLan(phone.req, phone.res, '/'), true);
    assert.equal(phone.out.status, 200);
    assert.match(String(phone.out.body), /RODIVA на телефоні/);
    assert.match(String(phone.out.body), /https:\/\/192\.168\.1\.23:8443\//);
    assert.match(String(phone.out.headers['content-security-policy']), /default-src 'none'/);
    const local = fake('127.0.0.1');
    assert.equal(handleLan(local.req, local.res, '/'), false, 'на самому комп’ютері — застосунок');
    const tls = fake('192.168.1.50', true);
    assert.equal(handleLan(tls.req, tls.res, '/fields'), false, 'за https — застосунок');
    const cert = fake('192.168.1.50', true);
    assert.equal(handleLan(cert.req, cert.res, '/rodiva-ca.crt'), true);
    assert.equal(cert.out.headers['content-type'], 'application/x-x509-ca-cert');
    const der = cert.out.body as Buffer;
    assert.ok(new X509Certificate(der).ca);
    // без режиму LAN нічого не перехоплюється
    Object.assign(config, { tlsPort: 0 });
    const off = fake('192.168.1.50');
    assert.equal(handleLan(off.req, off.res, '/'), false);
  } finally {
    Object.assign(config, { tlsPort: saved.tlsPort, tlsCertFile: saved.tlsCertFile, tlsKeyFile: saved.tlsKeyFile, tlsCaFile: saved.tlsCaFile });
    rmSync(dir, { recursive: true, force: true });
  }
});
