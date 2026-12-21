/** Keeps a timer and never clears it: a leak, which the repair tests fix. */
export class Ticker {
    private timer?: ReturnType<typeof setInterval>;
    ticks = 0;

    start(): void {
        this.timer = setInterval(() => this.tick(), 1000);
    }

    private tick(): void {
        this.ticks++;
    }
}
