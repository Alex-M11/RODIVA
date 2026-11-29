// Голосові нотатки: формат за сигнатурою, обмеження, прикріплення до спостереження, доступ за полем.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { login, setup, type TestEnv } from './helpers.js';
import { sniffAudio } from '../src/modules/voice/voice.routes.js';

let env: TestEnv;
before(async () => {
  env = await setup();
});
after(async () => {
  await env.close();
});

const webm = () => Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01]), Buffer.alloc(2000, 7)]);

test('сигнатури аудіо: WebM, Ogg, MP4, WAV, MP3; інше — ні', () => {
  assert.equal(sniffAudio(webm()), 'audio/webm');
  assert.equal(sniffAudio(Buffer.from('OggS\0\x02rest')), 'audio/ogg');
  assert.equal(sniffAudio(Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypM4A rest')])), 'audio/mp4');
  assert.equal(sniffAudio(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVEfmt ')])), 'audio/wav');
  assert.equal(sniffAudio(Buffer.from('ID3\x03\0\0')), 'audio/mpeg');
  assert.equal(sniffAudio(Buffer.from('MZ\x90\0 executable')), null);
  assert.equal(sniffAudio(Buffer.from('<svg onload=alert(1)>')), null);
});

test('завантаження, прикріплення до спостереження, доступ і видалення', async () => {
  const s = await login(env.base, 'student@rodiva.local');
  const f3 = env.s.fieldIds.f3;
  const up = (body: Buffer, type: string, q = '') => s.req('POST', `/api/v1/voice-notes?${q}`, undefined, { raw: body, headers: { 'Content-Type': type } });
  assert.equal((await up(webm(), 'audio/ogg')).status, 422); // заявлено не те
  assert.equal((await up(Buffer.from('MZ executable....'), 'audio/webm')).status, 422);
  assert.equal((await up(Buffer.alloc(0), 'audio/webm')).status, 422);
  assert.equal((await up(Buffer.concat([webm(), Buffer.alloc(3 * 1024 * 1024)]), 'audio/webm')).status, 413);
  assert.equal((await up(webm(), 'audio/webm', 'duration=999')).status, 422);
  const id = randomUUID();
  const r = await up(webm(), 'audio/webm;codecs=opus', `id=${id}&field_id=${f3}&duration=12.4`);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.id, id);
  assert.equal(r.body.duration_s, 12.4);
  const again = await up(webm(), 'audio/webm', `id=${id}`);
  assert.equal(again.body.duplicate, true); // повтор з черги не дублює

  // чужа нотатка не прикріплюється
  const s2 = await login(env.base, 'student2@rodiva.local');
  const other = await s2.req('POST', '/api/v1/voice-notes', undefined, { raw: webm(), headers: { 'Content-Type': 'audio/webm' } });
  assert.equal(other.status, 200);
  const obsBase = { field_id: f3, category: 'disease', description: 'Плями на листі — див. голосову нотатку', observed_at: new Date().toISOString() };
  assert.equal((await s.post('/api/v1/observations', { ...obsBase, voice_note_ids: [other.body.id] })).status, 422);
  const o = await s.post('/api/v1/observations', { ...obsBase, voice_note_ids: [id] });
  assert.equal(o.status, 201, o.text);
  const detail = (await s.get(`/api/v1/observations/${o.body.observation.id}`)).body;
  assert.deepEqual((detail.observation ?? detail).voice_note_ids, [id]);

  const own = await s.get(`/api/v1/voice-notes/${id}`);
  assert.equal(own.status, 200);
  assert.equal(own.headers.get('content-type'), 'audio/webm');
  assert.equal((await s2.get(`/api/v1/voice-notes/${id}`)).status, 404); // немає доступу до поля
  const a = await login(env.base, 'agronomist@rodiva.local');
  assert.equal((await a.get(`/api/v1/voice-notes/${id}`)).status, 200); // перевіряє спостереження
  assert.equal((await s.req('DELETE', `/api/v1/voice-notes/${id}`)).status, 409); // прикріплена
  assert.equal((await s2.req('DELETE', `/api/v1/voice-notes/${other.body.id}`)).status, 200);
  assert.equal((await s2.get(`/api/v1/voice-notes/${other.body.id}`)).status, 404);
});
