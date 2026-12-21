// A job whose status the models follow; the tests add an agent's change to it.
export type Status = 'idle' | 'running' | 'done';

export class Job {
    status: Status = 'idle';

    start(): void {
        if (this.status === 'idle') this.status = 'running';
    }

    finish(): void {
        if (this.status === 'running') this.status = 'done';
    }
}
