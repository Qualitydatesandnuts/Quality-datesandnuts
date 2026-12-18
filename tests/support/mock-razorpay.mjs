// A tiny stand-in for the Razorpay REST API, so payment flows can be tested
// without touching a real Razorpay account.
//   POST /v1/orders            -> creates order_mock_N
//   GET  /v1/payments/:id      -> returns a payment registered via /__mock/payments
//   POST /__mock/payments      -> test hook: register { id, order_id, amount, status }
//   POST /__mock/fail          -> test hook: { orders: bool, payments: bool } make calls fail
import http from 'node:http';

export function startMockRazorpay(port) {
  const payments = new Map();
  const fail = { orders: false, payments: false };
  let n = 0;

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const json = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
      const data = body ? JSON.parse(body) : {};
      if (req.method === 'POST' && req.url === '/v1/orders') {
        if (fail.orders) return json(500, { error: 'mock failure' });
        n += 1;
        return json(200, { id: `order_mock_${n}`, amount: data.amount, currency: data.currency, receipt: data.receipt, status: 'created' });
      }
      const m = /^\/v1\/payments\/(.+)$/.exec(req.url);
      if (req.method === 'GET' && m) {
        if (fail.payments) return json(500, { error: 'mock failure' });
        const p = payments.get(decodeURIComponent(m[1]));
        return p ? json(200, p) : json(404, { error: { code: 'BAD_REQUEST_ERROR', description: 'not found' } });
      }
      if (req.method === 'POST' && req.url === '/__mock/payments') {
        payments.set(data.id, { currency: 'INR', ...data });
        return json(200, { ok: true });
      }
      if (req.method === 'POST' && req.url === '/__mock/fail') {
        Object.assign(fail, data);
        return json(200, { ok: true });
      }
      json(404, { error: 'unknown mock route' });
    });
  });
  return new Promise((resolve) => server.listen(port, () => resolve(server)));
}
