/**
 * 通用异步事件流 —— 整个流式设计的地基。
 * 几乎原样照抄自 pi：packages/ai/src/utils/event-stream.ts。
 *
 * 一份数据支持两种消费方式：
 *  - for await (const ev of stream)  逐个拿增量事件
 *  - await stream.result()           只等最终结果
 */

export class EventStream<T, R = T> implements AsyncIterable<T> {
  private queue: T[] = [];
  private waiting: ((v: IteratorResult<T>) => void)[] = [];
  private done = false;
  private finalResult: Promise<R>;
  private resolveFinal!: (r: R) => void;

  constructor(
    private isComplete: (e: T) => boolean,
    private extractResult: (e: T) => R,
  ) {
    this.finalResult = new Promise((resolve) => {
      this.resolveFinal = resolve;
    });
  }

  push(event: T): void {
    if (this.done) return;
    if (this.isComplete(event)) {
      this.done = true;
      this.resolveFinal(this.extractResult(event));
    }
    const waiter = this.waiting.shift();
    if (waiter) waiter({ value: event, done: false });
    else this.queue.push(event);
  }

  /** 在没有「终止事件」时收尾（如出错提前结束）。 */
  end(): void {
    this.done = true;
    while (this.waiting.length > 0) {
      this.waiting.shift()!({ value: undefined as never, done: true });
    }
  }

  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    while (true) {
      if (this.queue.length > 0) {
        yield this.queue.shift()!;
      } else if (this.done) {
        return;
      } else {
        const result = await new Promise<IteratorResult<T>>((resolve) => this.waiting.push(resolve));
        if (result.done) return;
        yield result.value;
      }
    }
  }

  result(): Promise<R> {
    return this.finalResult;
  }
}

import type { AssistantMessage, AssistantMessageEvent } from "./types.ts";

/** AssistantMessageEvent 流：以 done / error 事件为终止，最终结果是 AssistantMessage。 */
export class AssistantMessageEventStream extends EventStream<AssistantMessageEvent, AssistantMessage> {
  constructor() {
    super(
      (e) => e.type === "done" || e.type === "error",
      (e) => {
        if (e.type === "done") return e.message;
        if (e.type === "error") return e.error;
        throw new Error("unexpected terminal event");
      },
    );
  }
}
