import { createServer } from 'node:http';

const port = Number(process.env.PORT || 5173);
const server = createServer((_req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('agy-run polyglot demo server is running\n');
});

server.listen(port, '127.0.0.1', () => {
  console.log(`[polyglot-demo] ready at http://127.0.0.1:${port}`);
});
