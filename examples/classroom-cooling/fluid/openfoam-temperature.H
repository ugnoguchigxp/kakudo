const fvPatch& boundary = this->patch();
const objectRegistry& registry = this->db();
const scalar heatCapacity = classroomValue(registry, "airHeatCapacity");
const scalar flow = classroomValue(registry, "circulation");
const scalar cooling = classroomSchedule(registry, "coolingWatts");
const scalar diffusivity = classroomValue(registry, "diffusivity");

this->refGrad() = 0;
this->refValue() = 0;
this->valueFraction() = 0;

if (boundary.name() == "supply")
{
    if (cooling > 0 && flow > 0)
    {
        const auto& returnFace = boundary.boundaryMesh()["return"];
        const auto& temperature = registry.lookupObject<volScalarField>("T");
        const scalarField returnTemperatures
        (
            temperature.boundaryField()[returnFace.index()].patchInternalField()
        );
        const scalar returnTemperature = gSum(returnFace.magSf() * returnTemperatures)
                                       / gSum(returnFace.magSf());
        const scalar inletSpeed = flow / gSum(boundary.magSf());
        this->refValue() = returnTemperature - cooling / (heatCapacity * flow);
        // Impose the target inlet enthalpy as the sum of advection and diffusion.
        this->valueFraction() = inletSpeed / (inletSpeed + diffusivity * boundary.deltaCoeffs());
    }
}
else
{
    const bool exterior = boundary.name() == "outside";
    const scalar conductance = classroomValue(registry, exterior ? "exteriorH" : "interiorH");
    const scalar surrounding = classroomSchedule(registry, exterior ? "outsideK" : "wallK");
    const scalar solar = boundary.name() == "sunlitFloor"
                       ? classroomSchedule(registry, "solarWatts") / gSum(boundary.magSf()) : 0;

    // The effective wall conductance already includes the surface heat resistance.
    this->refGrad() = (conductance * (surrounding - this->patchInternalField()) + solar)
                    / (heatCapacity * diffusivity);
}
