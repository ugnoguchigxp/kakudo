# Kakudo

[日本語](README.md)

Kakudo records the assumptions behind a decision, compares the options under those assumptions, and shows which assumption would have to change for the decision to change.

Estimates and comparisons go stale when the numbers move. Kakudo keeps the facts, estimates and open questions a decision relied on, searches for the best option under them, and reports break-even points such as "if this task takes more than 7 hours, the other option becomes cheaper". When you replace an estimate with a measured value, it lists the decisions that need another look.

> The bundled demos run on small, fictional data. To use Kakudo on a real problem you collect the conditions and data, build a model that fits the problem, and tune the settings. The command reports, the browser demos and the detailed guide are written in Japanese.

## What Kakudo does

The shared core is a three-step loop. The domain tools and demos are built on it.

| Step | What happens | Commands |
| --- | --- | --- |
| 1. Record assumptions | Keep facts, estimates (low, typical, high), open questions and decisions in an *assumption ledger* (YAML). | `kakudo init`, `kakudo ledger validate` |
| 2. Compare options | Search for feasible options with OR-Tools and check them with Z3. Rank them across the estimate range and find the values at which the ranking flips. When requirements conflict, show the conflicting set and the cheapest permitted change. | `kakudo design --compare`, `kakudo constraint-repair` |
| 3. Recheck decisions | Replace an estimate with a measurement and list every decision that depended on it. | `kakudo ledger record-measurement`, `kakudo ledger reassess` |

## Try the order-to-shipping example

An order sometimes has no delivery address, but shipping needs one. The example compares three ways to supply it: the address confirmed by the order desk, the one confirmed by the shipping desk, and the customer's registered address.

Install Python 3.11+ and [uv](https://docs.astral.sh/uv/), then run from the repository root:

```sh
uv sync --locked
uv run --locked kakudo design examples/order-shipping/comparison.json --compare
```

| Address source | Typical estimate | Result |
| --- | ---: | --- |
| Confirmed by the order desk | 6 hours | 1st |
| Confirmed by the shipping desk | 8 hours | 2nd |
| Registered customer address | 10 hours | Prototype only; includes checks and expected rework |

The report also names the estimate that decides the ranking: if importing the order-desk address takes **7 hours**, both options total 8 hours, and above that the shipping-desk option is shorter. [Input file](examples/order-shipping/comparison.json)

## What's included

### Commands

| Group | Commands | Purpose |
| --- | --- | --- |
| Decision core | `init`, `ledger`, `design`, `constraint-repair` | Record assumptions, compare options, repair conflicting requirements |
| Domain tools | `test-optimization`, `project-value`, `poc`, `reconcile`, `manufacturing-logistics` | Test planning, project evaluation, PoC record search, ERP/MES posting reconciliation, factory transfer planning |
| Shared records | `projects` | List and maintain the project records the tools write |
| Access | `serve`, `mcp` | Open the browser demos; call Kakudo from AI agents over MCP |

`uv run --locked kakudo --help` lists them; `uv run --locked kakudo <command> --help` shows each one.

### Modules

| Group | Modules in `src/kakudo/` |
| --- | --- |
| Decision core | `ledger`, `ledger_measurement`, `mapping`, `design*`, `comparison*`, `constraint_repair` |
| Shared records | `project_store`, `project_files`, `project_cli` |
| Software development | `effort`, `rfp`, `integration`, `test_optimization`, `project_value`, `poc` |
| Manufacturing and logistics | `manufacturing_logistics`, `reconciliation`, `workflow_periodicity` |
| Data analysis and estimation methods | `tabular_prediction`, `tabulens`, `problem` |
| Access | `mcp`, `demo_server` |

### Demos

33 browser demos, grouped by the kind of decision. The full list (in Japanese) is in [docs/demos.md](docs/demos.md).

| Group | Demos | Decisions |
| --- | ---: | --- |
| Software development | 11 | Estimates, design, testing and operations |
| Manufacturing and logistics | 12 | Production, quality, inventory, transport and staffing plans |
| Community | 5 | Waste collection, cooling, search and rescue, emergency care, crowd flow |
| Data analysis and estimation methods | 5 | Table models, text classification, Fermi estimates and other techniques on their own |

Demos that run entirely in the page open directly, for example `examples/waste-collection/index.html`. To browse all demos, including those that call Python or an AI model, start the local demo server:

```sh
uv run --locked --extra prediction --extra mcp dev
```

## Technology

The CLI and calculations are Python. The demo server is Node.js; it serves the pages and accepts calculation and AI requests from them on `127.0.0.1` only. OR-Tools searches for options and Z3 verifies them. PyTorch is used by the optional field-matching search (Sentence Transformers) and the classroom cooling simulation (with SciPy). Charts use the browser Canvas and SVG; the container loading view uses Three.js.

## Development

```sh
uv sync --locked --extra mcp --extra prediction
uv run --locked python development/check.py
```

`development/check.py` runs lint (ruff), the type check (pyright) and the Python tests both with and without the optional extras, as CI does. See [CONTRIBUTING.md](CONTRIBUTING.md), the development section of [docs/guide.md](docs/guide.md#開発環境) and the [changelog](CHANGELOG.md) (all in Japanese).

## License

Code and documents are MIT-licensed, including the eight sample specifications and their answer keys used for evaluation. [LICENSE](LICENSE)

- Three.js and HiGHS are MIT-licensed; their notices are in the bundled files. [Three.js](examples/container-shipping/three-bundle.js) · [HiGHS](examples/disaster-response/highs-runtime.js)
- Natural Earth map data is in the public domain. [Terms of use](https://www.naturalearthdata.com/about/terms-of-use/)
- Road data for the factory transfer demo is derived from © OpenStreetMap contributors and distributed under ODbL 1.0. [Bundled data](examples/manufacturing-logistics-optimization/nationwide-roads.js) · [OpenStreetMap copyright](https://www.openstreetmap.org/copyright) · [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/)
