// Loaded into the server under test with `node --import`. Every outbound fetch
// goes to the test's stand-in instead of the network, with the address the
// server asked for in a header. No setting of the app can do this.
const origin = process.env.TEST_FAKE_SNS_ORIGIN;
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init = {}) => {
  const url = new URL(String(input));
  return realFetch(`${origin}${url.pathname}${url.search}`, { ...init, headers: { 'x-asked-for': url.href } });
};
