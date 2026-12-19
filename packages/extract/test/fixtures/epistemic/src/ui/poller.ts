import { Job } from '../core/job';

export interface Registry {
    track(handle: ReturnType<typeof setInterval>): void;
}

/** Hands its timer to a registry the analysis does not follow: whether it is cleared is not known. */
export class Poller {
    private timer?: ReturnType<typeof setInterval>;

    constructor(private readonly registry: Registry, private readonly job: Job) {}

    start(): void {
        this.timer = setInterval(() => this.job.finish(), 1000);
        this.registry.track(this.timer);
    }
}

/** Keeps its timer to itself and never clears it: a leak. */
export class Ticker {
    private timer?: ReturnType<typeof setInterval>;

    start(): void {
        this.timer = setInterval(() => undefined, 1000);
    }
}
