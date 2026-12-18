import { startTestStack } from './server.mjs';

let stack;
export async function setup() {
  stack = await startTestStack();
}
export async function teardown() {
  await stack?.stop();
}
