# Status icon motion

The running tools icon pulses from full opacity to 40% and back over 1.6 seconds. Each of the eight 200 ms segments has six steps. Smaller opacity changes near the endpoints ease the direction change. The icon uses the existing running state and CSS. It needs no script, timer or new editor service.

The focused editor marks the document body with `data-lumine-input-active` while the caret is steady during typing and cursor movement. The pulse pauses for that interval. When blinking resumes after 500 ms of inactivity, the icon continues from the same point. An inactive window also pauses motion. Reduced motion uses a steady warning color.

## Isolated comparison

On Windows, Electron 45.8.2 ran 253 active development packages, One Day themes and a focused, wrapped 525 × 1276 editor at scale 1. Idle frame intervals were 6.06–6.07 ms. The initial comparison kept the same real Tasks icon in the status bar with no underline and varied only the animation. No build or remote operation ran. Core was `930f27e0d8` and Tasks was `1343172` with temporary style overrides.

Each variant ran in four fresh windows with two Python files and 24 keys per visit. Run the Core interaction benchmark with `--first-input py --rows 12000 --suggestions --presentation` and add `--without-popup` for the closed control. Both use a wheel reversal before typing. The pause prototype listened to keydown only, so the first key still interrupted active motion. The four blocks ran in A B D C, B C A D, C D B A and D A C B order, alternating open and closed. All 192 keys per variant had presentation feedback. The table gives median / p95 / maximum in milliseconds.

| Variant                                        | Input to presentation | Verified layout to presentation | Missed callbacks |
| ---------------------------------------------- | --------------------- | ------------------------------- | ---------------: |
| A · Static                                     | 12.43 / 21.97 / 38.38 | 7.41 / 12.36 / 17.16            |               21 |
| B · Original 1 s continuous pulse              | 20.74 / 32.97 / 51.66 | 15.25 / 22.36 / 27.17           |               80 |
| C · Original curve sampled by a timer at 30 Hz | 12.27 / 19.47 / 43.53 | 7.42 / 11.60 / 19.78            |               18 |
| D · Original pulse paused during typing        | 12.19 / 25.13 / 44.28 | 6.85 / 15.00 / 21.14            |               23 |

The original pulse added most of its delay after the edited row was ready. A separate CSS-only trial with 15 steps per half-second but no input pause still gave 15.06 ms median and 24.25 ms p95, compared with 12.37 and 19.57 ms for its static control. A registered custom property sampled at 30 Hz still triggered about 165 style updates per second in the idle trace.

## Earlier CSS measurements

Measure on a disposable profile with the status bar visible. Compare an idle tools tile carrying `data-running="true"` against the same tile with its animation disabled. Keep geometry probes outside timed input. In a separate idle trace count renderer `DrawFrame` events, then sample the icon's opacity over a complete cycle. The original loop drew about 165 frames per second. The new CSS drew 30, with no layout or paint events during that 1.5 s sample. A static tile drew none.

Three-second samples summed CPU time for the Electron main process and its direct children, including CPU time in the GPU process. With 100% representing one logical CPU, the original pulse used 15–16%, the final pulse about 4% and the static controls 0–1.6%. These are short local measurements. They do not measure graphics hardware utilization or power consumption.

The final comparison used the package stylesheet on a copy of the running tile mounted in place of the ordinary tile. The static control disabled animation on the same markup. The table covers four pairs, two with suggestions and two without. Host CPU usage ranged from 29% to 44% in these runs. Each variant received 192 keys, all with presentation feedback.

| Measurement                                    | Static                | Pulse with CSS pause  |
| ---------------------------------------------- | --------------------- | --------------------- |
| Input to presentation, median / p95 / max (ms) | 11.82 / 21.44 / 37.58 | 12.28 / 22.67 / 53.11 |
| After the first key per file (ms)              | 11.66 / 17.39 / 25.91 | 12.10 / 17.57 / 39.35 |
| Animation callback interval (ms)               | 6.07 / 6.11 / 24.28   | 6.07 / 6.11 / 48.45   |
| Missed callbacks                               | 18                    | 33                    |

An earlier pass reached 90% host CPU usage and was repeated. In the repeat one static window had a 656 ms gap between text input events and a 707.78 ms maximum input-to-presentation delay. With that original pair included, presentation was 12.86 / 37.58 / 707.78 ms for static and 12.68 / 22.67 / 53.11 ms for animated. The table uses a replacement pair for that workload. The cause of the outlier was not established.

The idle pulse still costs CPU. During editing, a separate check confirmed the icon retained the same opacity and resumed from that point after the editor returned to blinking. The small median difference does not guarantee identical worst-case latency.

## Three simultaneous indicators

A separate check combined the running tile with a busy dot and a Git fetch icon in the same bar. The fixtures used their package styles without running a job or contacting a remote. The static control disabled all three animations. Moving the caret or entering text paused all three, and enabling reduced motion removed them.

Across six pairs with 288 keys per variant, median / p95 / maximum presentation latency was 11.66 / 22.22 / 39.17 ms with static indicators and 12.03 / 25.52 / 96.80 ms with motion. The slowest animated trial took 66.86 ms to reach the first verified layout. Host CPU usage ranged from 20% to 39% for the controls and 19% to 58% with motion. Further attempts lost focus or closed the suggestions popup and were excluded. The tail remains variable. These runs cannot establish that the animation caused the longest stall.
