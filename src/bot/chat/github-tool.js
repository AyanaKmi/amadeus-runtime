// L4 public port: private github reader is replaced only so the original
// evidence-gate module can be imported verbatim. No network calls are made.
export const githubReader = {
  current() { return false; }
};
