import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer, get } from 'node:http';
import { PassThrough } from 'node:stream';
import { vboxFfmpegArgs } from '../lib/ffmpeg-args.mjs';
import { pipeFfmpeg } from '../lib/ffmpeg-stream.mjs';

const options = { timeout: 8000, skip: process.platform === 'win32' };

// Simula un proceso bloqueado en una lectura que no termina solo con SIGTERM.
function waitForInput(program) {
  return () => spawn(process.execPath, ['-e', `
    process.on('SIGTERM', () => {});
    process.stdin.resume();
    ${program}
  `]);
}

async function liveStream(t, spawnChild) {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const client = get(`http://127.0.0.1:${server.address().port}/`);
  client.on('error', error => {
    // Desconectar antes de las cabeceras provoca ECONNRESET en el cliente.
    assert.equal(error.code, 'ECONNRESET');
  });
  const [, response] = await once(server, 'request');
  const input = new PassThrough();
  const child = spawnChild();
  const closed = once(child, 'close');
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    return closed;
  });
  const started = pipeFfmpeg(input, child, response, 'copy');
  return { input, child, client, started, closed };
}

test('al desconectar antes del primer fotograma se cierra la entrada de FFmpeg', options, async t => {
  const { child, client, started, closed, input } = await liveStream(t, waitForInput("process.stderr.write('listo')"));
  await once(child.stderr, 'data');
  client.destroy();
  await assert.rejects(started, /cliente ha cerrado/);
  assert.deepEqual(await closed, [0, null]);
  assert.ok(input.destroyed);
});

test('al cerrar el vídeo se libera la señal en directo sin forzar la salida', options, async t => {
  const { client, started, closed, input } = await liveStream(t, waitForInput("process.stdout.write('vídeo')"));
  const [response] = await once(client, 'response');
  await started;
  assert.equal(response.statusCode, 200);
  response.destroy();
  assert.deepEqual(await closed, [0, null]);
  assert.ok(input.destroyed);
});

test('un error del sintonizador cierra el proceso durante el arranque', options, async t => {
  const { input, child, started, closed } = await liveStream(t, waitForInput("process.stderr.write('listo')"));
  await once(child.stderr, 'data');
  input.destroy(new Error('Señal interrumpida'));
  await assert.rejects(started, /Señal interrumpida/);
  assert.deepEqual(await closed, [0, null]);
});

test('si el proceso ignora SIGTERM y el cierre de stdin, se fuerza su salida', options, async t => {
  const { client, started, closed } = await liveStream(t, waitForInput("setInterval(() => {}, 1000); process.stdout.write('vídeo')"));
  await started;
  client.destroy();
  assert.deepEqual(await closed, [null, 'SIGKILL']);
});

test('FFmpeg real termina aunque el VBox deje de enviar datos sin cerrar la señal', options, async t => {
  const signal = spawnSync('ffmpeg', [
    '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=size=160x90:rate=15',
    '-f', 'lavfi', '-i', 'sine=sample_rate=48000', '-t', '8', '-c:v', 'libx264',
    '-preset', 'ultrafast', '-c:a', 'mp2', '-f', 'mpegts', 'pipe:1'
  ]);
  if (signal.error?.code === 'ENOENT') return t.skip('FFmpeg no está instalado');
  assert.equal(signal.status, 0, signal.stderr.toString());
  const { input, client, started, closed, child } = await liveStream(t, () => spawn('ffmpeg', vboxFfmpegArgs()));
  input.write(signal.stdout); // La emisión sigue abierta, sin EOF.
  await started;
  assert.equal(child.exitCode, null);
  client.destroy();
  const [, exitSignal] = await closed;
  assert.notEqual(exitSignal, 'SIGKILL');
  assert.ok(input.destroyed);
});
