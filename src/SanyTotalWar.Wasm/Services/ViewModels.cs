namespace SanyTotalWar.Wasm.Services;

using SanyTotalWar.Domain.Entities;

public sealed record TerrVm(
    Guid Id, string Name, Guid OwnerId, string OwnerName, string OwnerColor, bool My,
    double AreaKm2, int Limit, int Army, List<BuildingSpec> Buildings, int ActiveWars, bool Selected,
    long WorldVersion);

public sealed record SideVm(string Name, string Color, int Mob, double H, double S, double C, bool Me);

public sealed record WarVm(
    Guid Id, Guid TerritoryId, string Name, double ZoneKm2, int SideCap, List<SideVm> Sides, int MinutesLeft,
    int MyPoints, int PointsPossible, bool IAmSide, int MyMob,
    bool Ended, string? WinnerName, string? EndReason,
    long WorldVersion);

public sealed record FrontSideVm(string Name, string Color, int Mob, bool Me);

public sealed record FrontVm(
    Guid Id, string Name, double ZoneKm2, List<FrontSideVm> Sides, int MinutesLeft,
    int MyMob, int MyCap, int MyPoints, int MyPointsPossible, List<WarVm> Members, bool Merged,
    long WorldVersion);

public sealed record JournalVm(DateTime Time, string Kind, string Message);

public sealed record WorldVm(
    long Version, DateTime Now, List<TerrVm> Territories, List<WarVm> Wars, List<FrontVm> Fronts,
    List<JournalVm> Journal, int MyArmy, double MyArea, int MyLimit, Guid MyId, int MyActiveWars);
