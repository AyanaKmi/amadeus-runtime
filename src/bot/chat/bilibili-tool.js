// L4 public port: private bilibili reader is replaced only so the original
// evidence-gate module can be imported verbatim. No network calls are made.
export const bilibiliReader = {
  current() { return false; }
};
