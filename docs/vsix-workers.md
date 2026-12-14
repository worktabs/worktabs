# Short-lived workers for VSIX inspection

## Decision

Keep the asynchronous implementation from [#202](https://github.com/worktabs/worktabs/pull/202) for now. A worker is promising for a large import or update. It does not help an installed tab that already skips the archive. We have only two package sizes and one operating system. They do not establish a cutoff for switching implementations.

## Windows experiment

We used Electron 45.7.0 on Windows x64 and the same `readVsix` from `5367b2a` in both paths. The app had a hidden window and no editor. We inspected a local archive six times in one process, with a fresh process for each row. The worker received a path and returned metadata. Each job ended when its worker exited. No worker stayed alive between jobs. Timing includes worker startup. It excludes installation and rollback.

| Archive | Parser | Median job | Longest timer gap per run | Longest IPC round trip |
| --- | --- | ---: | ---: | ---: |
| 443 MiB | Main | 241 ms | 130–163 ms | 149 ms |
| 443 MiB | Worker | 297 ms | 17–20 ms | 1 ms |
| 1.8 MiB | Main | 2.5 ms | 16–17 ms | 3 ms |
| 1.8 MiB | Worker | 40.5 ms | 16–20 ms | 1 ms |

We used a 5 ms event loop monitor in main. In a separate pass a renderer sent an IPC request every 10 ms. The last column shows the maximum across all six jobs. It measures how long a request waited for main, excluding keyboard handling and painting. On the large archive the six direct IPC maxima ranged from 128 to 149 ms.

## Memory after the job

We sampled the Windows private bytes of the main process about every 10 ms. Values are MiB rounded to whole numbers. Peaks can fall between samples. The last column is 3.5 seconds after the last 300 ms idle sample.

| Archive | Parser | Before first | First peak | At first completion | After 300 ms | Highest of six | Final idle |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 443 MiB | Main | 36 | 661 | 665 | 665 | 1,109 | 665 |
| 443 MiB | Worker | 38 | 685 | 230 | 230 | 689 | 232 |
| 1.8 MiB | Main | 36 | 71 | 71 | 71 | 82 | 82 |
| 1.8 MiB | Worker | 39 | 80 | 80 | 80 | 89 | 81 |

The first peak covers samples before the completion timestamp. At final idle after large archives, main reported 102 MiB of used heap and 446 MiB of external memory with direct parsing, and 5 and 3 MiB respectively with the worker. The process still held about 194 MiB more than at startup in the worker case. Six jobs cannot establish long-term memory growth.

## Scope of the trial

A temporary Windows Electron app loaded the worker from `resources/app.asar`. A broken ZIP and a missing manifest gave the same errors in both paths, including the Japanese manifest error. We also simulated the 2 GiB file size guard, a worker exception and termination during a read. A retry on a valid archive returned the same metadata. The test waited for each exit before quitting.

Before adopting this approach, check the packaged Worktabs app on Windows and macOS, cancellation during shutdown and a full update including payload comparison. Measure archives with different entry counts and sizes. Keep file ownership, installation and rollback in main. Avoid a second parser, a resident pool or a fixed size threshold based only on these two examples.
