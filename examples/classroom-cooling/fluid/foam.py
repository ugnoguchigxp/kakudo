"""Build an OpenFOAM v2406 case from the classroom's shared geometry."""

from itertools import product
from math import ceil
from pathlib import Path

from simulate import AIR_CAPACITY, COP, MASS_CONDUCTANCE, OUTDOOR_CONDUCTANCE
from fluid.scenario import sample_points, velocity_points


SOLVER = "buoyantBoussinesqPimpleFoam"
AIR_HEAT_CAPACITY = 1.2 * 1005  # J/(m³ K)
VISCOSITY = 1.5e-5  # m²/s
PRANDTL = 0.71
MIXING_VISCOSITY = 0.080  # m²/s, unresolved room-air mixing
MIXING_PRANDTL = 0.85
EFFECTIVE_VISCOSITY = VISCOSITY + MIXING_VISCOSITY
DIFFUSIVITY = VISCOSITY / PRANDTL + MIXING_VISCOSITY / MIXING_PRANDTL
KELVIN = 273.15
SOURCE_DIR = Path(__file__).parent
PATCHES = ("outside", "walls", "sunlitFloor", "supply", "return")


def fast_storage(inputs):
    room = inputs["room_m"]
    air_capacity = AIR_HEAT_CAPACITY * room["width"] * room["height"] * room["depth"]
    return max(0, AIR_CAPACITY * 3_600_000 - air_capacity)


def vector(values):
    return "(" + " ".join(format(value, ".12g") for value in values) + ")"


def write_dict(case, name, body, field_class="dictionary"):
    path = case / name
    path.parent.mkdir(exist_ok=True, parents=True)
    path.write_text(
        f"FoamFile\n{{\n    version 2.0;\n    format ascii;\n"
        f"    class {field_class};\n    object {path.name};\n}}\n\n{body}\n",
        encoding="utf-8",
    )


def occupied_bounds(inputs):
    seats = inputs["seats"]
    low = (min(seat["position_m"][0] for seat in seats) - 0.5, 0.4,
           min(seat["position_m"][2] for seat in seats) - 0.5)
    high = (max(seat["position_m"][0] for seat in seats) + 0.5, 1.35,
            max(seat["position_m"][2] for seat in seats) + 0.5)
    return low, high


def block_mesh(inputs, cell_size):
    room = inputs["room_m"]
    supply, exhaust = inputs["supply_m"], inputs["return_m"]
    low, high = occupied_bounds(inputs)
    xs = sorted({0, room["width"], inputs["sunlit_floor_width_m"], low[0], high[0], *supply["x"], *exhaust["x"]})
    ys = sorted({0, room["height"], low[1], high[1], *supply["y"], *exhaust["y"]})
    zs = sorted({0, room["depth"], low[2], high[2]})
    points = list(product(xs, ys, zs))
    index = {point: i for i, point in enumerate(points)}
    faces = {name: [] for name in PATCHES}
    blocks = []
    counts = []
    intervals = (zip(xs, xs[1:]), zip(ys, ys[1:]), zip(zs, zs[1:]))
    for (x0, x1), (y0, y1), (z0, z1) in product(*intervals):
        corners = [(x0, y0, z0), (x1, y0, z0), (x1, y1, z0), (x0, y1, z0),
                   (x0, y0, z1), (x1, y0, z1), (x1, y1, z1), (x0, y1, z1)]
        vertices = [index[point] for point in corners]
        cells = [ceil(length / cell_size - 1e-10) for length in (x1 - x0, y1 - y0, z1 - z0)]
        counts.append(cells[0] * cells[1] * cells[2])
        blocks.append(f"hex {vector(vertices)} {vector(cells)} simpleGrading (1 1 1)")
        center_x, center_y = (x0 + x1) / 2, (y0 + y1) / 2
        inlet = supply["x"][0] < center_x < supply["x"][1] and supply["y"][0] < center_y < supply["y"][1]
        outlet = exhaust["x"][0] < center_x < exhaust["x"][1] and exhaust["y"][0] < center_y < exhaust["y"][1]
        front = "supply" if inlet else "return" if outlet else "walls"
        floor = "sunlitFloor" if center_x < inputs["sunlit_floor_width_m"] else "walls"
        for at_edge, name, side in (
            (z0 == 0, front, (0, 3, 2, 1)),
            (z1 == room["depth"], "walls", (4, 5, 6, 7)),
            (x0 == 0, "outside", (0, 4, 7, 3)),
            (x1 == room["width"], "walls", (1, 2, 6, 5)),
            (y1 == room["height"], "walls", (3, 7, 6, 2)),
            (y0 == 0, floor, (0, 1, 5, 4)),
        ):
            if at_edge:
                faces[name].append([vertices[i] for i in side])
    boundary = []
    for name, patch_faces in faces.items():
        patch_kind = "patch" if name in ("supply", "return") else "wall"
        vertices = "\n".join(map(vector, patch_faces))
        boundary.append(f"{name}\n{{\n    type {patch_kind};\n    faces (\n{vertices}\n    );\n}}")
    return (
        "convertToMeters 1;\nvertices (\n" + "\n".join(map(vector, points)) + "\n);\nblocks (\n"
        + "\n".join(blocks) + "\n);\nboundary (\n" + "\n".join(boundary) + "\n);",
        sum(counts),
    )


def dynamic_code(name, body, entry="code", declarations=""):
    helpers = (SOURCE_DIR / "openfoam-inputs.H").read_text(encoding="utf-8")
    return f"""
    name {name};
    codeInclude #{{
        #include "fvCFD.H"
        #include "OFstream.H"
    #}};
    codeOptions #{{ -I$(LIB_SRC)/finiteVolume/lnInclude -I$(LIB_SRC)/meshTools/lnInclude #}};
    codeLibs #{{ -lfiniteVolume -lmeshTools #}};
    localCode #{{
{helpers}
    #}};
    {declarations}
    {entry} #{{
{body}
    #}};
"""


def write_fields(case, initial_k):
    vent = dynamic_code("classroomVelocity", """
        const scalar flow = classroomSchedule(this->db(), "coolingWatts") > 0
                            ? classroomValue(this->db(), "circulation") : 0;
        const scalar sign = this->patch().name() == "supply" ? -1 : 1;
        operator==(sign * flow / gSum(this->patch().magSf()) * this->patch().nf());
    """)
    temperature = dynamic_code(
        "classroomTemperature", (SOURCE_DIR / "openfoam-temperature.H").read_text(encoding="utf-8"),
    )
    fields = {
        "U": ("volVectorField", "0 1 -1 0 0 0 0", "(0 0 0)", "noSlip;",
              "codedFixedValue; value uniform (0 0 0);" + vent,
              "codedFixedValue; value uniform (0 0 0);" + vent),
        "p_rgh": ("volScalarField", "0 2 -2 0 0 0 0", "0", "fixedFluxPressure; value uniform 0;",
                  "fixedFluxPressure; value uniform 0;", "fixedFluxPressure; value uniform 0;"),
        "p": ("volScalarField", "0 2 -2 0 0 0 0", "0", "calculated; value uniform 0;",
              "calculated; value uniform 0;", "calculated; value uniform 0;"),
        "T": ("volScalarField", "0 0 0 1 0 0 0", initial_k, "codedMixed; "
              f"value uniform {initial_k}; refValue uniform {initial_k}; refGradient uniform 0; "
              "valueFraction uniform 0;" + temperature, None, "zeroGradient;"),
        "alphat": ("volScalarField", "0 2 -1 0 0 0 0", "0", "calculated; value uniform 0;",
                   "calculated; value uniform 0;", "calculated; value uniform 0;"),
    }
    for name, (kind, units, initial, wall, inlet, outlet) in fields.items():
        patches = dict.fromkeys(PATCHES, wall)
        patches.update(supply=inlet or wall, **{"return": outlet})
        boundary = "\n".join(f"    {patch}\n    {{\n        type {value}\n    }}" for patch, value in patches.items())
        body = f"dimensions [{units}];\ninternalField uniform {initial};\nboundaryField\n{{\n{boundary}\n}}"
        write_dict(case, f"0/{name}", body, kind)


def probe_function(name, field, positions):
    points = "\n".join(map(vector, positions))
    return f"""
    {name}
    {{
        type probes;
        libs (sampling);
        writeControl writeTime;
        interpolationScheme cellPoint;
        fields ({field});
        probeLocations (\n{points}\n        );
    }}"""


def write_controls(case, inputs, *, until_s, max_co, max_step, restart=False, probes=True,
                   seats_only=False, sample_interval_s=None):
    balance = dynamic_code(
        "classroomBalance", (SOURCE_DIR / "openfoam-balance.H").read_text(encoding="utf-8"),
        entry="codeExecute", declarations="codeData #{ autoPtr<OFstream> record; #};",
    )
    observations = ""
    if probes:
        seats = [seat["position_m"] for seat in inputs["seats"]]
        observations = probe_function("temperature", "T", seats if seats_only else sample_points(inputs))
        observations += probe_function("velocity", "U", seats if seats_only else velocity_points(inputs))
    start_from = "latestTime" if restart else "startTime"
    write_dict(case, "system/controlDict", f"""
application {SOLVER};
startFrom {start_from};
startTime 0;
stopAt endTime;
endTime {until_s};
deltaT 0.2;
adjustTimeStep yes;
maxCo {max_co};
maxDeltaT {max_step};
writeControl adjustableRunTime;
writeInterval {sample_interval_s or inputs['sample_period_s']};
purgeWrite {'2' if restart else '1'};
writeFormat binary;
writePrecision 12;
timeFormat general;
timePrecision 12;
runTimeModifiable no;
functions
{{
    balance
    {{
        type coded;
        libs (utilityFunctionObjects);
        executeControl timeStep;
        executeInterval 1;
        {balance}
    }}
    {observations}
}}
""")


def write_schedule(case, inputs, mode, *, envelope=True):
    room = inputs["room_m"]
    exterior_area = room["height"] * room["depth"]
    all_surface_area = 2 * sum(room[a] * room[b] for a, b in (("width", "height"), ("width", "depth"), ("height", "depth")))
    port_area = sum((inputs[name]["x"][1] - inputs[name]["x"][0]) * (inputs[name]["y"][1] - inputs[name]["y"][0])
                    for name in ("supply_m", "return_m"))
    write_dict(case, "constant/classroomInputs", f"""
airHeatCapacity {AIR_HEAT_CAPACITY};
diffusivity {DIFFUSIVITY};
circulation {inputs['flow_m3_s']};
intervalSeconds {inputs['power_interval_s']};
exteriorH {1000 * OUTDOOR_CONDUCTANCE / exterior_area if envelope else 0};
interiorH {1000 * MASS_CONDUCTANCE / (all_surface_area - exterior_area - port_area) if envelope else 0};
outsideK {vector(t + KELVIN for t in inputs['outdoor_c'])};
wallK {vector(t + KELVIN for t in mode['wall_c'])};
solarWatts {vector(1000 * q for q in inputs['solar_kw'])};
peopleWatts {vector(1000 * q for q in inputs['occupied_kw'])};
coolingWatts {vector(1000 * COP * p for p in mode['power_kw'])};
""")


def write_case(case, inputs, mode, *, cell_size, until_s, max_co, max_step, envelope=True, probes=True,
               storage=True, seats_only=False):
    mesh, cells = block_mesh(inputs, cell_size)
    write_dict(case, "system/blockMeshDict", mesh)
    write_fields(case, inputs["initial_air_c"] + KELVIN)
    write_controls(case, inputs, until_s=until_s, max_co=max_co, max_step=max_step, probes=probes, seats_only=seats_only)
    write_schedule(case, inputs, mode, envelope=envelope)
    write_dict(case, "constant/g", "dimensions [0 1 -2 0 0 0 0];\nvalue (0 -9.81 0);", "uniformDimensionedVectorField")
    write_dict(case, "constant/transportProperties", f"""
transportModel Newtonian;
nu {EFFECTIVE_VISCOSITY};
beta 0.00333333333333;
TRef 300;
Pr {EFFECTIVE_VISCOSITY / DIFFUSIVITY};
Prt {MIXING_PRANDTL};
""")
    write_dict(case, "constant/turbulenceProperties", "simulationType laminar;")
    write_dict(case, "system/fvSchemes", """
ddtSchemes { default Euler; }
gradSchemes { default Gauss linear; }
divSchemes
{
    default none;
    div(phi,U) Gauss limitedLinearV 1;
    div(phi,T) Gauss limitedLinear 1;
    div((nuEff*dev2(T(grad(U))))) Gauss linear;
}
laplacianSchemes { default Gauss linear uncorrected; }
interpolationSchemes { default linear; }
snGradSchemes { default uncorrected; }
fluxRequired { default no; p_rgh; }
""")
    write_dict(case, "system/fvSolution", """
solvers
{
    p_rgh { solver GAMG; smoother GaussSeidel; tolerance 1e-8; relTol 0.02; }
    p_rghFinal { $p_rgh; relTol 0; }
    transport { solver PBiCGStab; preconditioner DILU; tolerance 1e-9; relTol 0.02; }
    "(U|T)" { $transport; }
    "(U|T)Final" { $transport; relTol 0; }
}
PIMPLE { nOuterCorrectors 1; nCorrectors 2; nNonOrthogonalCorrectors 0; pRefCell 0; pRefValue 0; }
relaxationFactors { equations { ".*" 1; } }
""")
    low, high = (vector(point) for point in occupied_bounds(inputs))
    write_dict(case, "system/topoSetDict", f"""
actions
(
    {{ name occupied; type cellSet; action new; source boxToCell; box {low} {high}; }}
);
""")
    occupied_kw = max(inputs["occupied_kw"])
    first_occupied = next((i for i, kw in enumerate(inputs["occupied_kw"]) if kw > 0), 0)
    occupied_intervals = sum(kw > 0 for kw in inputs["occupied_kw"])
    inertia = ""
    if storage:
        room = inputs["room_m"]
        ratio = fast_storage(inputs) / (AIR_HEAT_CAPACITY * room["width"] * room["height"] * room["depth"])
        inertia = f"""
fastInteriorStorage
{{
    type scalarCodedSource;
    selectionMode all;
    fields (T);
    name classroomStorage;
    codeInclude #{{ #include "fvCFD.H" #}};
    codeCorrect #{{ #}};
    codeConstrain #{{ #}};
    codeAddSup #{{
        // Fast interior surfaces share the local air temperature in this model.
        // This adds only storage, while transport and supply use the air heat capacity.
        const dimensionedScalar capacityRatio("capacityRatio", dimless, {ratio:.14g});
        eqn -= capacityRatio * fvm::ddt(eqn.psi());
    #}};
}}
"""
    write_dict(case, "constant/fvOptions", f"""
people
{{
    type scalarSemiImplicitSource;
    selectionMode cellSet;
    cellSet occupied;
    timeStart {first_occupied * inputs['power_interval_s']};
    duration {occupied_intervals * inputs['power_interval_s']};
    volumeMode absolute;
    sources {{ T {{ explicit {1000 * occupied_kw / AIR_HEAT_CAPACITY}; implicit 0; }} }}
}}
{inertia}
""")
    return cells
