// Keeps the test stack (API on :4100 serving the built frontend from dist/, plus
// the fake Razorpay) running for Playwright and Lighthouse. Ctrl+C to stop.
import { startTestStack } from './server.mjs';

const stack = await startTestStack({ quiet: false });
console.log('Test stack ready on http://localhost:4100');
const stop = async () => { await stack.stop(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
