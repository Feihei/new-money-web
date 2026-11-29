import { describe, expect, it } from 'vitest';
import {
  App,
  chain,
  OnEnter,
  OnExit,
  sys,
  StateDef,
} from '../src/core/ecs/app';
import { defineMessage } from '../src/core/ecs/messages';

class Counter {
  constructor(public value = 0) {}
}
class Label {
  constructor(public text = '') {}
}
class Marker {}

const Phase = new StateDef<'A' | 'B'>('Phase', 'A');

const Ping = defineMessage<{ at: number }>('Ping');

describe('mini-ECS', () => {
  it('runs tuple members in registration order', () => {
    const app = new App();
    const order: string[] = [];
    app.addSystems(
      'Update',
      chain(
        sys('a', () => void order.push('a')),
        sys('b', () => void order.push('b')),
        sys('c', () => void order.push('c')),
      ),
    );
    app.update();
    expect(order).toEqual(['a', 'b', 'c']);
  });

  it('chain does not flush Commands between systems (坑 43)', () => {
    const app = new App();
    app.world.setRes(new Counter());
    const seen: [number, string][] = [];
    app.addSystems(
      'Update',
      chain(
        sys('writer', (w) => {
          w.res(Counter).value = 42;
          w.cmd.insertRes(new Label('deferred'));
        }),
        sys('reader', (w) => {
          seen.push([w.res(Counter).value, w.tryRes(Label)?.text ?? 'missing']);
        }),
      ),
    );
    app.update();
    expect(seen).toEqual([[42, 'missing']]);
    expect(app.world.res(Label).text).toBe('deferred');
  });

  it('Commands land at the end of the schedule', () => {
    const app = new App();
    const seen: number[] = [];
    app.addSystems(
      'Update',
      chain(
        sys('writer', (w) => {
          w.cmd.spawn(new Marker());
        }),
        sys('reader', (w) => {
          seen.push(w.q1(Marker).length);
        }),
      ),
    );
    app.update();
    expect(seen).toEqual([0]);
    expect(app.world.q1(Marker)).toHaveLength(1);
  });

  it('messages: later system sees them same frame, earlier one next frame', () => {
    const app = new App();
    const log: string[] = [];
    let frame = 0;
    app.addSystems(
      'Update',
      chain(
        sys('early', (_w, rt) => {
          for (const m of rt.read(Ping)) log.push(`early:${frame}:${m.at}`);
        }),
        sys('late', (w, rt) => {
          for (const m of rt.read(Ping)) log.push(`late:${frame}:${m.at}`);
          if (frame === 0) w.send(Ping, { at: 1 });
        }),
        sys('after', (_w, rt) => {
          for (const m of rt.read(Ping)) log.push(`after:${frame}:${m.at}`);
        }),
      ),
    );
    app.update();
    frame = 1;
    app.update();
    frame = 2;
    app.update();
    expect(log).toEqual(['after:0:1', 'early:1:1', 'late:1:1']);
  });

  it('messages expire after two frames', () => {
    const app = new App();
    let got = 0;
    let frame = 0;
    app.addSystems(
      'Update',
      sys('reader', (w, rt) => {
        got += rt.read(Ping).length;
        if (frame === 0) w.send(Ping, { at: frame });
        frame++;
      }),
    );
    app.update();
    app.update();
    app.update();
    // 自读自写：读在写之前，所以只可能读到一次
    expect(got).toBe(1);
  });

  it('state transitions apply after PreUpdate and before Update', () => {
    const app = new App();
    app.initState(Phase);
    const log: string[] = [];
    app.addSystems(
      'PreUpdate',
      sys('pre', (w) => void log.push(`pre:${w.state(Phase).current}`)),
    );
    app.addSystems(
      'Update',
      sys('upd', (w) => void log.push(`upd:${w.state(Phase).current}`)),
    );
    app.addSystems(OnExit(Phase, 'A'), sys('exitA', () => void log.push('exitA')));
    app.addSystems(OnEnter(Phase, 'B'), sys('enterB', () => void log.push('enterB')));

    app.update();
    app.nextState(Phase).set('B');
    app.update();
    expect(log).toEqual(['pre:A', 'upd:A', 'pre:A', 'exitA', 'enterB', 'upd:B']);
  });

  it('OnEnter of the initial state never runs', () => {
    const app = new App();
    app.initState(Phase);
    let ran = 0;
    app.addSystems(OnEnter(Phase, 'A'), sys('enterA', () => void ran++));
    app.update();
    app.update();
    expect(ran).toBe(0);
  });
});
