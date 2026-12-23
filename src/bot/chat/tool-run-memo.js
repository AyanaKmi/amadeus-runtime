// 一次运行内的临时备忘（不落盘、不进会话存档）。
//
// 会话对象每轮唤醒都是新建的，用 WeakMap 挂在它上面：运行结束后自然可回收，
// 也不会被 JSON 序列化写进会话存档。工具用它记住"本轮已经查过什么"，
// 用来识别重复/被覆盖的查询范围。

const memos = new WeakMap();

export function runMemoOf(session) {
  if (!session || typeof session !== 'object') return null;
  let memo = memos.get(session);
  if (!memo) {
    memo = { seq: 0, entries: new Map() };
    memos.set(session, memo);
  }
  return memo;
}

/** 取下一个序号（每个 run 内单调递增），用于给模型一个可读的"第 N 次"定位。 */
export function nextRunSeq(memo) {
  if (!memo) return 0;
  memo.seq += 1;
  return memo.seq;
}
