using namespace Foam;

static const dictionary& classroomInputs(const objectRegistry& db)
{
    static const IOdictionary inputs
    (
        IOobject("classroomInputs", db.time().constant(), db,
                 IOobject::MUST_READ, IOobject::NO_WRITE, false)
    );
    return inputs;
}

static scalar classroomValue(const objectRegistry& db, const word& key)
{
    return classroomInputs(db).get<scalar>(key);
}

static scalar classroomSchedule(const objectRegistry& db, const word& key)
{
    const scalarList values(classroomInputs(db).lookup(key));
    const Time& clock = db.time();
    const scalar midpoint = clock.value() - clock.deltaTValue() / 2;
    const label interval = label(floor(midpoint / classroomValue(db, "intervalSeconds")));
    return values[max(label(0), min(interval, values.size() - 1))];
}
