export type JobStatus = 'idle' | 'running' | 'done' | 'archived';

export class Job {
    status: JobStatus = 'idle';

    start(): void {
        if (this.status !== 'idle') return;
        this.status = 'running';
    }

    finish(): void {
        if (this.status !== 'running') return;
        this.status = 'done';
    }

    /** The next status comes from a saved copy: the analysis cannot tell which. */
    restore(text: string): void {
        this.status = JSON.parse(text).status;
    }

    async loadPlugin(name: string): Promise<unknown> {
        return import(name);
    }
}
