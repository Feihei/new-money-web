/** 消息类型标识（Bevy `Message` 的运行时身份）。 */
export class MessageType<T> {
  constructor(readonly name: string) {}
}

export function defineMessage<T>(name: string): MessageType<T> {
  return new MessageType<T>(name);
}

interface Entry {
  seq: number;
  frame: number;
  msg: unknown;
}

class Buffer {
  entries: Entry[] = [];
  start = 0;
  seq = 0;
}

/**
 * 双缓冲消息：写入那一帧就能被后来的读者读到，保留两帧（Bevy `Messages` 语义）。
 * 读者按自身游标取「没读过的」，所以读得比写早的 system 要等下一帧。
 */
export class Messages {
  private bufs = new Map<unknown, Buffer>();
  private frame = 0;

  private buf(type: MessageType<unknown>): Buffer {
    let b = this.bufs.get(type);
    if (!b) {
      b = new Buffer();
      this.bufs.set(type, b);
    }
    return b;
  }

  send<T>(type: MessageType<T>, msg: T): void {
    const b = this.buf(type as MessageType<unknown>);
    b.entries.push({ seq: ++b.seq, frame: this.frame, msg });
  }

  /** 取 `seq > cursor` 的消息，返回新的游标。 */
  read<T>(type: MessageType<T>, cursor: number): [T[], number] {
    const b = this.buf(type as MessageType<unknown>);
    const out: T[] = [];
    for (let i = b.start; i < b.entries.length; i++) {
      const entry = b.entries[i]!;
      if (entry.seq > cursor) {
        out.push(entry.msg as T);
        cursor = entry.seq;
      }
    }
    return [out, cursor];
  }

  /** 帧末调用：丢掉只活了两帧之前的条目。 */
  age(): void {
    this.frame++;
    for (const b of this.bufs.values()) {
      while (b.start < b.entries.length && b.entries[b.start]!.frame < this.frame - 1) b.start++;
      if (b.start > 1024 && b.start * 2 > b.entries.length) {
        b.entries = b.entries.slice(b.start);
        b.start = 0;
      }
    }
  }
}
