# elpaso-quake-network

[![CI](https://github.com/CIELO-G/elpaso-quake-network/actions/workflows/ci.yml/badge.svg)](https://github.com/CIELO-G/elpaso-quake-network/actions/workflows/ci.yml)

Automated earthquake and quarry-blast monitoring for the El Paso, Texas area.
The pipeline downloads continuous data from 14 Raspberry Shake stations and the
UTEP broadband station EP.KIDD, picks P and S arrivals with machine-learning
detectors, associates and locates events, and keeps a reviewed catalog. A
dashboard is used to review events, and confirmed events are published at
<https://cielo-g.github.io/elpaso-seismic>.

It runs continuously on one machine, one day at a time, about 30 hours behind
real time.

## Pipeline

`run_pipeline.py` runs the steps below in this order, each as a subprocess.

| Step | Script | What it does |
|---|---|---|
| Ingest | `1-ingestion/ingest.py` | Downloads miniSEED and StationXML from the Raspberry Shake and EarthScope FDSN services in one-hour chunks, with retries. A SQLite table tracks what has been fetched. |
| Noise (optional) | `6-noise/noise.py` | Computes one power spectral density (PPSD) per channel-day and a daily summary row in SQLite. |
| Process | `2-processing/process.py` | Removes the instrument response to velocity, detrends, tapers and band-pass filters. |
| Detect | `3-detection/detect.py` | Picks P and S arrivals with PhaseNet and measures amplitudes. |
| Associate | `4-association/associate.py` | Groups picks into events with GaMMA, gives a first location and a local magnitude (Hutton and Boore, 1987). |
| Second detector (optional) | `3-detection/phaseno/step.py` | Picks with PhaseNO, associates separately, and adds only the events PhaseNet missed. |
| Catalog | `5-catalog/catalog.py` | Merges each day into the running catalog, assigns permanent event IDs and labels likely false events for review. |

After each day, confirmed events are exported for the public site
(`scripts/export_public_site.py`).

Every step skips work that is already done, so any step or day can be re-run
safely. A bad station or day is logged and skipped; it does not stop the run.
Catalog files are written atomically and under a lock.

## Review and quality control

- **Review dashboard:** a FastAPI service with a map, event list, waveforms and
  picks. A reviewer confirms or rejects each event, sets its type (earthquake,
  quarry blast) and can relocate it with NonLinLoc. Every decision is also
  appended to a separate history file.
- **Triage:** events with too few core stations, or that follow a regional
  earthquake listed by the USGS, are labelled so they sort last in the review
  queue. Triage never changes a review decision.
- **Waveform checks:** corrupt samples are removed before filtering, and
  per-station data completeness and health are reported.
- **Template matching:** `scripts/build_templates.py` and
  `scripts/run_template_match.py` use confirmed quarry blasts as EQcorrscan
  templates to find similar events (see `scripts/README.md`).

## Setup

```bash
conda env create -f environment.yml
conda activate elpaso-quake
```

The two detectors run in their own environments:

```bash
conda env create -f 3-detection/phasenet/environment-phasenet.yml   # TensorFlow
conda env create -f 3-detection/phaseno/environment-phaseno.yml     # optional
```

Model weights are not in this repository. Put the pretrained PhaseNet model
`190703-214543` from the [PhaseNet repository](https://github.com/AI4EPS/PhaseNet)
in `3-detection/model/`. For PhaseNO see `3-detection/phaseno/README_ELPASO.md`.
Relocation needs NonLinLoc; see `nlloc/README.md`.

## Running

```bash
python run_pipeline.py --validate                              # check services, disk, GPU, config
python run_pipeline.py --start 2026-01-01 --end 2026-01-01     # one day, all steps
python run_pipeline.py --continuous                            # resume and keep up with new data
python run_pipeline.py --gap-fill                              # find and fill days with missing data
```

In continuous mode a failed day is retried five times, then skipped, and an
email alert is sent if the `ALERT_EMAIL_TO` and `ALERT_SMTP_*` environment
variables are set. Each step also runs on its own, for example
`python 2-processing/process.py --config 2-processing/config.yaml --start 2026-01-29 --end 2026-01-29`.
Settings for each step are in its `config.yaml`.

## Dashboard

```bash
python -m dashboard              # native window
python -m dashboard --browser    # default browser, http://127.0.0.1:8000
python -m dashboard --app        # also starts and supervises the pipeline
```

`deploy/app/build_app.sh` builds a macOS app that launches the last form.

The dashboard listens on localhost only by default. To reach it from another
machine, turn on the login and bind to the network:

```bash
export DASHBOARD_AUTH_ENABLED=1 DASHBOARD_USERNAME=admin DASHBOARD_PASSWORD='...'
python -m dashboard --host 0.0.0.0
```

Binding beyond localhost without the login is refused unless
`--allow-insecure` is given. The API also exports the catalog as CSV and
QuakeML.

## Stations

`stations.json` is the station list for every step. Add or retire a station
with `python scripts/add_station.py add ...` (or `retire`), or from the
dashboard; both validate the entry and check that the data service has the
station.

| Type | Channels | Sensors |
|---|---|---|
| Raspberry Shake RS3D | `EH?` | three-component geophone |
| Raspberry Shake RS4D | `EHZ`, `EN?` | vertical geophone and three-component accelerometer |
| Broadband (EP.KIDD) | `HH?` | three-component seismometer |

Coordinates in `stations.json` are the public ones. Surveyed positions, where
they exist, are read from an optional `stations.local.json` that is not
tracked. `scripts/import_deployment.py` brings a temporary deployment that
arrives as local miniSEED files (for example a nodal array) into the same
archive layout, so the later steps run unchanged.

## Outputs

Everything the pipeline writes goes under `output/` (not tracked):

```
output/
├── 1-raw/{year}/{jday}/         raw miniSEED, one file per channel-day
├── 1-metadata/                  StationXML
├── 2-processed/{year}/{jday}/   response-removed, filtered miniSEED
├── 3-picks/{year}/{jday}/       picks, one CSV per day
├── 4-events/{year}/{jday}/      daily events and pick assignments
├── 5-catalog/                   catalog.csv, assignments.csv, review history
├── 6-noise/                     daily spectra and noise.db
└── pipeline_status.json         live status read by the dashboard
```

Event IDs have the form `ep20260101T103653`: a two-letter source (`ep`
PhaseNet, `po` PhaseNO, `tm` template matching) and the origin time of the
event's first solution in UTC. An ID never changes, including across a full
catalog rebuild.

## Tests

```bash
pytest tests/
```

There are more than 460 tests. GitHub Actions runs them on every push and
pull request, and once a week runs the whole pipeline on one day of real data.

## Repository layout

```
run_pipeline.py     orchestrator (single run, continuous, gap-fill)
1-ingestion/ … 6-noise/   one folder per step, each with its config.yaml
lib/                shared code: config, catalog locking, event IDs, location,
                    magnitude, triage, noise, station admin
dashboard/          FastAPI service and web front end
scripts/            station admin, template matching, public export, NonLinLoc grids
tests/              unit tests
deploy/app/         macOS app launcher
```

## Built on

[ObsPy](https://github.com/obspy/obspy),
[PhaseNet](https://github.com/AI4EPS/PhaseNet),
[PhaseNO](https://github.com/sun-hongyu/PhaseNO),
[GaMMA](https://github.com/AI4EPS/GaMMA),
[NonLinLoc](https://github.com/alomax/NonLinLoc),
[EQcorrscan](https://github.com/eqcorrscan/EQcorrscan) and
[FastAPI](https://github.com/fastapi/fastapi). Data come from the
[Raspberry Shake](https://raspberryshake.org) network and
[EarthScope](https://www.earthscope.org).

## License

MIT. See `LICENSE`.
