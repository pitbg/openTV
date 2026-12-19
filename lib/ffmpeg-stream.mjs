const STOP_TIMEOUT_MS = 3000;

function terminate(ffmpeg) {
  const running = () => ffmpeg.pid && ffmpeg.exitCode === null && ffmpeg.signalCode === null;
  if (!running()) return;
  ffmpeg.kill('SIGTERM');
  // ChildProcess.killed solo confirma el envío de la señal, no la salida.
  const timer = setTimeout(() => {
    if (!running()) return;
    console.warn(`VBox FFmpeg pid=${ffmpeg.pid} sigue activo tras ${STOP_TIMEOUT_MS} ms, enviando SIGKILL`);
    ffmpeg.kill('SIGKILL');
  }, STOP_TIMEOUT_MS);
  timer.unref();
  ffmpeg.once('exit', () => clearTimeout(timer));
}

// La promesa se resuelve al recibir vídeo. Solo cabe reintentar con otro
// codificador mientras no se hayan enviado las cabeceras al cliente.
export function pipeFfmpeg(input, ffmpeg, response, encoder) {
  return new Promise((resolve, reject) => {
    let lastError = '';
    let started = false;
    let endReason;

    function finish(error, reason = error ? 'error' : 'normal') {
      if (endReason) return;
      endReason = reason;
      response.off('close', onDisconnect);
      // Destruir el origen de pipe() no cierra el destino. FFmpeg puede
      // quedarse leyendo de pipe:0 o esperando a escribir en pipe:1.
      input.destroy();
      ffmpeg.stdin.destroy();
      ffmpeg.stdout.destroy();
      if (error) terminate(ffmpeg);

      if (!started) return reject(error);
      if (response.destroyed || response.writableEnded) return;
      if (error) {
        console.error('VBox FFmpeg:', error.message.slice(-500));
        response.destroy();
      } else response.end();
    }

    function onDisconnect() {
      finish(new Error('El cliente ha cerrado el stream.'), 'desconexión');
    }

    ffmpeg.once('spawn', () => console.log(`VBox FFmpeg pid=${ffmpeg.pid} inicio encoder=${encoder}`));
    ffmpeg.on('error', finish);
    ffmpeg.stderr.on('error', finish);
    ffmpeg.stderr.on('data', chunk => { lastError = (lastError + chunk.toString()).slice(-1500); });
    ffmpeg.once('close', (code, signal) => {
      if (!started || code !== 0) finish(new Error(lastError || 'FFmpeg no ha producido señal de vídeo.'));
      else finish();
      if (ffmpeg.pid) console.log(`VBox FFmpeg pid=${ffmpeg.pid} fin motivo=${endReason} resultado=${signal ?? code}`);
    });
    response.once('close', onDisconnect);
    input.on('error', finish);
    ffmpeg.stdin.on('error', finish);
    ffmpeg.stdout.on('error', finish);
    ffmpeg.stdout.once('data', chunk => {
      if (endReason || response.destroyed) return;
      started = true;
      response.writeHead(200, {
        'Content-Type': 'video/mp2t',
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no',
        'X-OpenTV-Video-Encoder': encoder
      });
      response.write(chunk);
      ffmpeg.stdout.pipe(response, { end: false });
      resolve();
    });
    input.pipe(ffmpeg.stdin);
  });
}
