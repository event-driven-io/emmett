import { Scheduler, type ScheduledTask } from '@event-driven-io/emmett';
import { TransformStream } from 'node:stream/web';
import { v4 as uuid } from 'uuid';

export const notifyAboutNoActiveReadersStream = <Item>(
  onNoActiveReaderCallback: (
    stream: NotifyAboutNoActiveReadersStream<Item>,
  ) => void,
  options: NotifyAboutNoActiveReadersOptions = {},
) => new NotifyAboutNoActiveReadersStream(onNoActiveReaderCallback, options);

export type NotifyAboutNoActiveReadersOptions = {
  streamId?: string;
  intervalCheckInMs?: number;
  scheduler?: Scheduler;
};

export class NotifyAboutNoActiveReadersStream<Item> extends TransformStream<
  Item,
  Item
> {
  private nextCheck: ScheduledTask | null = null;
  private scheduler: Scheduler | undefined;
  public readonly streamId: string;
  private _isStopped: boolean = false;
  public get hasActiveSubscribers() {
    return !this._isStopped;
  }

  constructor(
    private onNoActiveReaderCallback: (
      stream: NotifyAboutNoActiveReadersStream<Item>,
    ) => void,
    options: NotifyAboutNoActiveReadersOptions = {},
  ) {
    super();
    // TODO: Investigate how to properly handle cancellation in TransformStream
    // super({
    //   cancel: (reason) => {
    //     console.log('Stream was canceled. Reason:', reason);
    //     this.stopChecking();
    //   },
    // });
    this.streamId = options?.streamId ?? uuid();

    this.onNoActiveReaderCallback = onNoActiveReaderCallback;
    this.scheduler = options?.scheduler;

    this.scheduleCheck(options?.intervalCheckInMs ?? 20);
  }

  private scheduleCheck(interval: number) {
    const check = () => {
      if (this.readable.locked) this.scheduleCheck(interval);
      else this.stopChecking();
    };

    this.nextCheck = (this.scheduler ?? Scheduler.system).schedule(
      check,
      interval,
      { unref: true },
    );
  }

  private stopChecking() {
    if (!this.nextCheck) return;

    this.nextCheck.cancel();
    this.nextCheck = null;
    this._isStopped = true;
    this.onNoActiveReaderCallback(this);
  }
}
