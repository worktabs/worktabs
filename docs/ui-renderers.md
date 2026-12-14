# Keeping the Worktabs pages responsive

## Decision

Keep separate views for the sidebar, the header with Harness, and dialogs. The empty page already fits in the header as shown in [#203](https://github.com/worktabs/worktabs/pull/203). Moving the remaining pages into one renderer would couple the sidebar to report rendering and require a different permission model for each page.

## Experiment

On Windows x64 with Electron 45.7.0 we loaded the pages from `1ea87c8` in a hidden 1280 × 800 window. We compared three WebContentsViews with a temporary local shell containing one frame per page. Each frame had a distinct origin under the same site and a dedicated message port. Both versions used the real page scripts, empty repository data and synthetic IPC responses, without an editor or chat. We alternated three fresh processes per layout. The table gives medians across those three launches.

| Layout | Renderer count | Idle private memory | After Settings and Harness | First Settings layout |
| --- | ---: | ---: | ---: | ---: |
| Separate views | 3 | 76.7 MiB | 78.5 MiB | 10.1 ms |
| Frames with scoped ports | 2 | 57.1 MiB | 57.6 MiB | 13.7 ms |

We summed private bytes across all renderer processes reported by Electron. All three frames shared one renderer ID even though Electron counted two renderers. We sampled 600 ms after loading and 500 ms after requesting a report. The Settings timer ended when the General panel acquired a nonzero width. These measurements exclude frame presentation and cannot be added to a separate whole-app memory measurement.

## What happens when Harness is busy

Four times per launch we ran a synthetic 160 ms synchronous task in the report. After a 25 ms timer in main we dispatched a focus request to the sidebar and timed its completion. Across twelve requests per layout the separate views took 0–1 ms and the shared renderer took 121–135 ms. The timer did not fire at the exact requested time. This test isolates contention on the renderer thread. It does not estimate the duration of a real report or chat.

## Permissions and remaining checks

The temporary shell kept sandboxing, web security and context isolation. It served a fixed asset list and matched the expected origin and frame window before binding each port. Each page failed to read the parent document, and requests outside the test allowlist were denied. Earlier same-origin frames exposed sibling APIs.

The ports covered only a few read operations. A production change would also need to validate arguments, revoke ports on navigation and prevent stale documents from using dialog, file and graph commands. The measured delay already rules out the trial design. We stopped before porting the other commands or testing native focus, IME, visualizer recovery and macOS. The existing sender checks and separate editor and chat views remain in place.
