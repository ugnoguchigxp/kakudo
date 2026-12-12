const fvMesh& room = mesh();
const Time& clock = room.time();
const volScalarField& temperature = room.lookupObject<volScalarField>("T");
const surfaceScalarField& phi = room.lookupObject<surfaceScalarField>("phi");
const scalar capacity = classroomValue(room, "airHeatCapacity");
const scalar diffusivity = classroomValue(room, "diffusivity");
const label supply = room.boundaryMesh().findPatchID("supply");
const label recirculation = room.boundaryMesh().findPatchID("return");
const scalar inFlow = -gSum(phi.boundaryField()[supply]);
const scalar outFlow = gSum(phi.boundaryField()[recirculation]);
scalar cooling = capacity *
(
    gSum(phi.boundaryField()[supply] * temperature.boundaryField()[supply])
  + gSum(phi.boundaryField()[recirculation] * temperature.boundaryField()[recirculation])
);
scalar exterior = 0;
scalar interior = 0;
const scalar solar = classroomSchedule(room, "solarWatts");

forAll(room.boundary(), index)
{
    const auto& boundary = room.boundary()[index];
    const scalar conducted = capacity * gSum
    (
        diffusivity * temperature.boundaryField()[index].snGrad() * boundary.magSf()
    );
    if (boundary.name() == "outside")
    {
        exterior += conducted;
    }
    else if (index == supply || index == recirculation)
    {
        cooling -= conducted;
    }
    else
    {
        interior += conducted;
    }
}
interior -= solar;

if (!record.valid())
{
    const fileName directory = clock.path() / "postProcessing/balance";
    mkDir(directory);
    record.reset(new OFstream(directory / (clock.timeName() + ".dat")));
    record->precision(14);
    *record << "# seconds dt meanK supplyM3s returnM3s coolingW exteriorW interiorW solarW peopleW" << nl;
}
*record << clock.value() << ' ' << clock.deltaTValue() << ' '
        << gSum(temperature.primitiveField() * room.V()) / gSum(room.V()) << ' '
        << inFlow << ' ' << outFlow << ' ' << cooling << ' '
        << exterior << ' ' << interior << ' ' << solar << ' '
        << classroomSchedule(room, "peopleWatts") << nl;
