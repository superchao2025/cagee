// 按键串行的异步锁：同一个会话的“读记录、等虚拟机、写记录”流程不能交错。
// 不可重入，只在对外入口加锁。

export class KeyedLock {
  private tails = new Map<string, Promise<void>>();

  /** 一次登记全部键，按调用顺序排队，不会互相等待成环。 */
  run<T>(keys: (string | undefined)[], task: () => Promise<T>): Promise<T> {
    const unique = [...new Set(keys.filter((key): key is string => !!key))];
    const result = Promise.all(unique.map((key) => this.tails.get(key))).then(task);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    for (const key of unique) this.tails.set(key, tail);
    void tail.then(() => {
      for (const key of unique) if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return result;
  }
}
