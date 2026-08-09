const responseToken = String.fromCharCode(
  111, 112, 101, 110, 99, 104, 97, 109, 98, 101, 114,
  45, 50, 55, 53, 50, 45, 105, 112, 99,
);

const disconnect = () => {
  if (!process.connected) return;
  try { process.disconnect(); } catch { /* already disconnected */ }
};

if (typeof process.send !== 'function') {
  process.exitCode = 2;
} else {
  process.once('message', (message) => {
    if (typeof message?.challenge !== 'string' || !message.challenge) {
      process.exitCode = 4;
      disconnect();
      return;
    }
    process.send({ challenge: message.challenge, responseToken }, (error) => {
      if (error) process.exitCode = 3;
      disconnect();
    });
  });
}
