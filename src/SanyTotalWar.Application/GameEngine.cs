namespace SanyTotalWar.Application;

using SanyTotalWar.Application.Abstractions;
using SanyTotalWar.Application.Models;
using SanyTotalWar.Domain;
using SanyTotalWar.Domain.Common;
using SanyTotalWar.Domain.Entities;
using SanyTotalWar.Domain.Policies;

public sealed record EngineEvent(string Kind, string Message);

public sealed record ReinforceOption(Guid TerritoryId, string Name, int Army, double DistanceM, bool Adjacent, bool HasAirport);

public sealed record TransferOption(Guid TerritoryId, string Name, int Army, int Limit, bool HasAirport);

public sealed class GameEngine
{
    public const double MinLoopAreaM2 = 900;
    public const double MinZoneAreaM2 = 350;
    public const double MinPieceAreaM2 = 250;
    public const double LoopClosureM = 90;
    public const double PointCaptureRadiusM = 80;
    public const double FortressRadiusM = 500;
    public const double TouchToleranceM = 0;     // UC-04: объединение только при реальном касании/перекрытии границ
    public const double ArcAnchorToleranceM = 60; // допустимый зазор каждого конца дуги до границы той же своей территории
    public const double MinSplitPieceM2 = 1500;

    private readonly IWorldRepository _repo;
    private readonly IGeometryService _geo;
    private readonly BotDirector _bots = new();
    private readonly Random _rng = new();
    private double _hourAccumulator;

    // Кэш площади/лимита территории: инвалидация по reference-идентичности t.Parts
    // (все geometry-mutators присваивают новый список через ToParts — см. Territory.Parts).
    private readonly Dictionary<Guid, (List<TerritoryPart> Parts, double Area, int Limit)> _areaCache = new();

    public GameEngine(IWorldRepository repo, IGeometryService geo)
    {
        _repo = repo;
        _geo = geo;
    }

    public World W => _repo.World;

    // --------------------------------------------------------------- UC-01/02/03/04/06/07: маршрут и захват

    public List<EngineEvent> AddTrack(Guid playerId, List<GeoPoint> points)
    {
        var events = new List<EngineEvent>();
        var world = W;
        lock (world.Gate)
        {
            var player = world.PlayerById(playerId);
            if (player is null || points is null || points.Count < 2)
            {
                world.Bump();
                return events;
            }

            var meters = GeoMath.TrackLengthM(points);

            // UC-10.5: километры внутри зон активных войн игрока кормят бой, а не тыл
            var zoneWalks = ZoneWalkMeters(playerId, points);
            var zoneMeters = 0.0;
            foreach (var v in zoneWalks.Values) zoneMeters += v;
            var homeMeters = Math.Max(0, meters - zoneMeters);

            // По юзер-кейсам петля — это ЛЮБОЕ самопересечение маршрута;
            // «конец возле начала» — просто частный случай (участок между
            // точкой пересечения и текущим концом = захватываемая кольцо).
            var closedByTouch = points.Count >= 6 &&
                         GeoMath.ApproxDistanceM(points[0], points[^1]) <= LoopClosureM;
            GeoShape? loopShape = null;
            var crossedSelf = points.Count >= 4 && _geo.TryExtractLoop(points, out loopShape);
            var closed = closedByTouch || crossedSelf;

            if (player.IsBot && meters > 80)
            {
                world.RecentTracks.RemoveAll(t => world.GameNow - t.AtGameTime > TimeSpan.FromHours(3));
                world.RecentTracks.Add(new TrackMark
                {
                    PlayerId = playerId,
                    Points = points.ToList(),
                    AtGameTime = world.GameNow,
                    Loop = closed,
                });
                if (world.RecentTracks.Count > 30)
                    world.RecentTracks.RemoveRange(0, world.RecentTracks.Count - 30);
            }

        AwardZoneWalkers(playerId, zoneWalks, events);
        VisitWarPoints(playerId, points, events);

        // UC-01/04: петля (самопересечение или конец у начала) или дуга: старт и финиш на одной своей земле
        GeoShape? captureShape = null;
        if (closed)
        {
            if (closedByTouch)
            {
                if (!_geo.TryBuildShape(points, MinLoopAreaM2, out var shape, out var error))
                {
                    events.Add(new EngineEvent("warn", $"Петля не принята: {error}"));
                }
                else
                {
                    captureShape = shape!;
                }
            }
            else if (loopShape is not null)
            {
                var areaM2 = _geo.AreaKm2(new[] { loopShape }) * 1e6;
                if (areaM2 < MinLoopAreaM2)
                {
                    events.Add(new EngineEvent("warn",
                        $"Петля не принята: слишком мала ({areaM2:0} м², нужно ≥ {MinLoopAreaM2:0} м²) — обведите участок пошире"));
                }
                else
                {
                    captureShape = loopShape;
                }
            }
        }
        else if (TryArcCapture(player, points, meters, events, out var arcShape, out var arcError))
        {
            captureShape = arcShape;
        }
        else if (arcError is not null)
        {
            events.Add(arcError);
        }

        // UC-01/02: войска за марш начисляются на участок, порождённый этим же маршрутом
        var plot = captureShape is not null
            ? ProcessCapture(player, captureShape, homeMeters, events)
            : null;
        if (captureShape is null && !closed && meters > 40)
            events.Add(new EngineEvent("info", $"Марш {meters:0} м — не замкнут, захвата нет"));

        // участка нет (марш не замкнут, петля отклонена, петля целиком на чужой земле) — прежний начёт на тыл
        if (plot is null)
        {
            var home = OwnTerritoryCovering(playerId, points[^1]) ?? LargestOwn(playerId);
            if (home is null)
                events.Add(new EngineEvent("warn", "У вас нет территории — войска за марш не начисляются"));
            else
                AwardMarch(home, homeMeters, events);
        }

        CoalesceOwnTerritories(world, player.Id);

        world.Bump();
        return events;
        }
    }

    // UC-02/03: начисление марша на целевую землю с учётом её лимита
    private void AwardMarch(Territory home, double homeMeters, List<EngineEvent> events)
    {
        var world = W;
        var limit = ArmyLimitOf(home);
        var raw = ArmyPolicy.SoldiersForWalk(homeMeters, ArmyPolicy.WalkBonusMul(home));
        var before = home.Army;
        home.Army = Math.Min(limit, home.Army + raw);
        var gained = home.Army - before;
        if (gained > 0)
        {
            events.Add(new EngineEvent("army", $"+{gained} солдат за марш {homeMeters:0} м"));
            world.Log("army", $"{home.Name}: пополнение +{gained} (марш {homeMeters:0} м)");
        }
        if (raw > gained)
        {
            events.Add(new EngineEvent("warn", $"Лимит армии «{home.Name}» ({limit}) достигнут — войска не начисляются (UC-03)"));
            world.Log("system", $"{home.Name} (UC-03): лимит {limit}, войска не начисляются");
        }
    }

    private bool TryArcCapture(
        Player player, List<GeoPoint> points, double meters,
        List<EngineEvent> events, out GeoShape? arcShape, out EngineEvent? error)
    {
        arcShape = null;
        error = null;
        if (meters < 120) return false;

        var world = W;
        var start = points[0];
        var end = points[^1];

        bool Anchored(GeoPoint p, List<GeoShape> shapes)
        {
            if (_geo.CoversPoint(shapes, p)) return true;
            var probe = GeoShape.Simple(new List<GeoPoint> { p, p, p });
            return _geo.DistanceMeters(new[] { probe }, shapes) <= ArcAnchorToleranceM;
        }

        // Дуга принимается только когда ОБА конца якорятся к ОДНОЙ И ТОЙ ЖЕ своей территории
        // (внутри неё или не дальше ArcAnchorToleranceM от её границы).
        // Ровно один конец (или концы на разных землях) — не дуга: «мост»/обрезок не захватывает.
        Territory? anchor = null;
        var startAnchored = false;
        var endAnchored = false;
        foreach (var t in world.TerritoriesOf(player.Id))
        {
            var shapes = PartsAsShapes(t);
            var s = Anchored(start, shapes);
            var e = Anchored(end, shapes);
            if (s) startAnchored = true;
            if (e) endAnchored = true;
            if (s && e)
            {
                anchor = t;
                break;
            }
        }

        if (anchor is null)
        {
            if (startAnchored || endAnchored)
                error = new EngineEvent("warn",
                    "Дуга не принята: маршрут должен начинаться и заканчиваться на одной своей территории");
            return false;
        }

        var ring = points.ToList();
        ring.Add(ring[0]);
        if (!_geo.TryBuildShape(ring, MinLoopAreaM2, out var shape, out var buildError))
        {
            error = new EngineEvent("warn", $"Дуга не принята: {buildError}");
            return false;
        }

        arcShape = shape;
        return true;
    }

    private void CoalesceOwnTerritories(World world, Guid playerId)
    {
        var owned = world.TerritoriesOf(playerId).ToList();
        var again = true;
        while (again)
        {
            again = false;
            for (var i = 0; i < owned.Count && !again; i++)
            {
                for (var j = i + 1; j < owned.Count && !again; j++)
                {
                    var a = owned[i];
                    var b = owned[j];
                    if (_geo.DistanceMeters(PartsAsShapes(a), PartsAsShapes(b)) > TouchToleranceM) continue;
                    var target = AreaKm2(a) >= AreaKm2(b) ? a : b;
                    var other = target == a ? b : a;
                    var merged = _geo.Union(PartsAsShapes(target).Concat(PartsAsShapes(other)));
                    var beforeArmy = target.Army + other.Army;
                    foreach (var o in owned.Where(x => x.Id == other.Id).ToList()) world.Territories.Remove(o);
                    owned.Remove(other);
                    owned.Remove(target);
                    target.Parts = ToParts(merged);
                    target.Army = beforeArmy;
                    world.Log("capture", $"UC-04 · Смежные земли объединены в «{target.Name}»: {AreaKm2(target):0.00} км², армия {target.Army}, лимит {ArmyLimitOf(target)}");
                    owned.Add(target);
                    again = true;
                }
            }
        }
    }

    private void VisitWarPoints(Guid playerId, List<GeoPoint> points, List<EngineEvent> events)
    {
        var world = W;
        foreach (var war in world.ActiveWars.Where(w => w.IsParticipant(playerId)).ToList())
        {
            var taken = 0;
            foreach (var p in war.Points.Where(p => p.OwnerSidePlayerId == playerId && !p.Visited).ToList())
            {
                foreach (var tp in points)
                {
                    if (GeoMath.ApproxDistanceM(p.Position, tp) > PointCaptureRadiusM) continue;
                    p.Visited = true;
                    war.SideOf(playerId)!.Score++;
                    taken++;
                    break;
                }
            }
            if (taken == 0) continue;
            var side = war.SideOf(playerId)!;
            var cap = WarPolicy.SideTroopCap(war.ZoneAreaKm2);
            var before = side.Mobilized;
            side.Mobilized = Math.Min(cap, side.Mobilized + taken * WarPolicy.PointSoldiers);
            var soldiers = side.Mobilized - before;
            world.Log("war", $"UC-10.5 · {war.Name}: {world.PlayerById(playerId)?.Name} посещает {taken} своих точек " +
                             $"(+{taken} очк., +{soldiers} в бой, {side.Mobilized}/{cap})");
            events.Add(new EngineEvent("war", $"Очки контроля +{taken} и +{soldiers} солдат в бой ({war.Name})"));
        }
    }

    // UC-10.5: длина пути внутри каждой активной зоны войны, где игрок — сторона;
    // сегмент относится к первой накрывшей его зоне (зоны разных фронтов не пересекаются)
    private Dictionary<War, double> ZoneWalkMeters(Guid playerId, List<GeoPoint> points)
    {
        var result = new Dictionary<War, double>();
        var wars = W.ActiveWars.Where(w => w.IsParticipant(playerId)).ToList();
        if (wars.Count == 0 || points.Count < 2) return result;
        var shapes = wars.ToDictionary(w => w, w => ShapesOf(w.ZoneParts));
        for (var i = 1; i < points.Count; i++)
        {
            var a = points[i - 1];
            var b = points[i];
            var mid = new GeoPoint((a.Lat + b.Lat) * 0.5, (a.Lng + b.Lng) * 0.5);
            foreach (var w in wars)
            {
                if (!_geo.CoversPoint(shapes[w], mid)) continue;
                result.TryGetValue(w, out var acc);
                result[w] = acc + GeoMath.ApproxDistanceM(a, b);
                break;
            }
        }
        return result;
    }

    private void AwardZoneWalkers(Guid playerId, Dictionary<War, double> zoneWalks, List<EngineEvent> events)
    {
        var world = W;
        foreach (var (war, metersInZone) in zoneWalks)
        {
            var side = war.SideOf(playerId);
            var raw = WarPolicy.ZoneSoldiersForWalk(metersInZone);
            if (side is null || raw <= 0) continue;
            var cap = WarPolicy.SideTroopCap(war.ZoneAreaKm2);
            var before = side.Mobilized;
            side.Mobilized = Math.Min(cap, side.Mobilized + raw);
            var gained = side.Mobilized - before;
            if (gained <= 0) continue;
            world.Log("war", $"UC-10.5 · {war.Name}: {world.PlayerById(playerId)?.Name} +{gained} в бой " +
                             $"за {metersInZone:0} м в зоне ({side.Mobilized}/{cap})");
            events.Add(new EngineEvent("war", $"«{war.Name}»: +{gained} за ходьбу в зоне ({side.Mobilized}/{cap})"));
        }
    }

    // возвращает участок игрока, порождённый этим маршрутом (null — земля не оформлена)
    private Territory? ProcessCapture(Player player, GeoShape loop, double homeMeters, List<EngineEvent> events)
    {
        var world = W;

        // 1) зоны-претензии на чужие земли (войны решаются ПОСЛЕ оформления своего участка,
        //    чтобы у первого захвата сразу была собственная земля как источник)
        var claims = world.Territories
            .Where(t => t.OwnerId != player.Id)
            .Select(t => new { Terr = t, Zone = _geo.Intersection(loop, PartsAsShapes(t)) })
            .Select(x => new { x.Terr, x.Zone, ZoneKm2 = _geo.AreaKm2(x.Zone) })
            .Where(x => x.ZoneKm2 * 1e6 >= MinZoneAreaM2)
            .ToList();

        // 2) свой участок: новая земля или объединение (UC-01/UC-04)
        var otherLand = world.Territories
            .Where(t => t.OwnerId != player.Id)
            .SelectMany(PartsAsShapes)
            .ToList();
        var freeAll = _geo.Difference(new[] { loop }, otherLand);
        var free = freeAll
            .Where(s => _geo.AreaKm2(new[] { s }) * 1e6 >= MinLoopAreaM2)
            .ToList();
        var freeKm2 = _geo.AreaKm2(free);

        var owned = world.TerritoriesOf(player.Id).ToList();
        var touched = owned
            .Where(t => _geo.DistanceMeters(new[] { loop }, PartsAsShapes(t)) <= TouchToleranceM)
            .ToList();
        Territory? plot = null;
        if (touched.Count == 0)
        {
            if (freeKm2 * 1e6 >= MinPieceAreaM2)
            {
                var t = new Territory
                {
                    OwnerId = player.Id,
                    Name = world.NextTerritoryName("Сектор"),
                    Parts = ToParts(free),
                    CreatedAtGameTime = world.GameNow,
                };
                world.Territories.Add(t);
                plot = t;
                world.Log("capture", $"UC-01 · Захвачено {freeKm2:0.00} км² — новая территория «{t.Name}» (лимит {ArmyLimitOf(t)})");
                events.Add(new EngineEvent("capture", $"Новая территория «{t.Name}»: {freeKm2:0.00} км²"));
            }
        }
        else
        {
            var target = touched.OrderByDescending(AreaKm2).First();
            var absorbed = touched.Where(t => t.Id != target.Id).ToList();
            var merged = _geo.Union(
                PartsAsShapes(target).Concat(free).Concat(absorbed.SelectMany(PartsAsShapes)));
            var addedArmy = absorbed.Sum(t => t.Army);
            foreach (var other in absorbed) world.Territories.Remove(other);
            target.Parts = ToParts(merged);
            target.Army += addedArmy;
            plot = target;
            var newArea = AreaKm2(target);
            world.Log("capture", $"UC-04 · Объединение в «{target.Name}»: {newArea:0.00} км², армия {target.Army}, лимит {ArmyLimitOf(target)}");
            events.Add(new EngineEvent("capture", $"Территории объединены: {newArea:0.00} км² (лимит {ArmyLimitOf(target)})"));
        }

        // UC-01/02: марш начисляется на оформленный участок ДО оформления войн —
        // свежие войска видны мобилизации StartWar/JoinWar этого же трека
        if (plot is not null) AwardMarch(plot, homeMeters, events);

        // 3) войны по зонам-претензиям
        foreach (var claim in claims)
        {
            // несколько войн против одной земли разрешены: реальное пересечение
            // (площадь ≥ MinZoneAreaM2, а не голое касание границы) с зоной
            // идущей войны на том же контексте — вступление (UC-07), а остаток
            // зоны оформляет отдельную новую войну (UC-06)
            var active = world.ActiveWars
                .Where(w => w.ContextTerritoryId == claim.Terr.Id)
                .ToList();

            var joined = false;
            foreach (var w in active)
            {
                if (OverlapAreaM2(claim.Zone, ShapesOf(w.ZoneParts)) < MinZoneAreaM2) continue;
                if (w.IsParticipant(player.Id)) continue;
                JoinWar(player, w, events); // отказ («нет войск») не отменяет новый фронт
                joined = true;
            }

            var warShapes = active.SelectMany(w => ShapesOf(w.ZoneParts)).ToList();
            var residual = warShapes.Count > 0
                ? _geo.Difference(claim.Zone, warShapes)
                : claim.Zone;
            var residualKm2 = _geo.AreaKm2(residual);

            if (residual.Count > 0 && residualKm2 * 1e6 >= MinZoneAreaM2)
            {
                StartWar(player, claim.Terr, residual, residualKm2, events);
            }
            else if (!joined)
            {
                events.Add(new EngineEvent("info", "Зона целиком внутри идущей войны — второй фронт не объявлен"));
            }
        }

        return plot;
    }

    // --------------------------------------------------------------- UC-06/07: войны

    private void StartWar(Player attacker, Territory defender, List<GeoShape> zone, double zoneKm2, List<EngineEvent> events)
    {
        var world = W;
        var defTotal = defender.Army;
        var sideCap = WarPolicy.SideTroopCap(zoneKm2);
        var defMob = Math.Min(WarPolicy.DefenderMobilization(defender.Army, zoneKm2, AreaKm2(defender)), sideCap);
        // война объявляется так же с нулевым штабом: претензия не зависит от армии;
        // войска добираются ходьбой и подкреплениями (UC-08)
        var source = PickCommitSource(attacker.Id, zone, includeEmptySource: true);
        if (source is null)
        {
            events.Add(new EngineEvent("warn", "Нет своей земли рядом с зоной — война не началась"));
            return;
        }

        var atkTotal = source.Army;
        var atkMob = source.Army <= 0
            ? 0
            : Math.Max(1, Math.Min(Math.Min(source.Army, (int)Math.Floor(source.Army * WarPolicy.AttackerCommitShare)), sideCap));
        source.Army -= atkMob;
        defender.Army -= defMob;

        var war = new War
        {
            Name = world.NextTerritoryName("Война №"),
            ZoneParts = ToParts(zone),
            ContextTerritoryId = defender.Id,
            ContextOwnerAtStart = defender.OwnerId,
            ZoneAreaKm2 = zoneKm2,
            StartedAtGameTime = world.GameNow,
            LastJoinAtGameTime = world.GameNow,
            NextCycleAtGameTime = world.GameNow + WarPolicy.CyclePeriod,
            PointsPerCycle = WarPolicy.PointsPerCycle(zoneKm2),
        };
        war.Sides.Add(new WarSide { PlayerId = attacker.Id, Mobilized = atkMob, SourceTerritoryId = source.Id });
        war.Sides.Add(new WarSide { PlayerId = defender.OwnerId, Mobilized = defMob, SourceTerritoryId = defender.Id });
        GeneratePoints(war);
        world.Wars.Add(war);

        world.Log("war", $"UC-06 · {war.Name}: {attacker.Name} вторгается на земли {world.PlayerById(defender.OwnerId)?.Name}. " +
                         $"Зона {zoneKm2:0.00} км², лимит {sideCap} войск на сторону. В войну ушли {atkMob} из {atkTotal} атакующих и {defMob} из {defTotal} обороняющихся; остальная армия остаётся вне войны");
        events.Add(new EngineEvent("war", $"ВОЙНА! {war.Name}: зона {zoneKm2:0.00} км², ваши войска в зоне: {atkMob}/{sideCap}"));
        if (atkMob == 0)
        {
            events.Add(new EngineEvent("warn", "Ты вошёл в войну без войск — беги в зону и подкрепляйся (UC-08)"));
        }
    }

    private void JoinWar(Player joiner, War war, List<EngineEvent> events)
    {
        var world = W;
        var zone = ShapesOf(war.ZoneParts);
        var source = PickCommitSource(joiner.Id, zone);
        if (source is null)
        {
            events.Add(new EngineEvent("warn", "Нет войск, чтобы вступить в войну"));
            return;
        }
        var sideCap = WarPolicy.SideTroopCap(war.ZoneAreaKm2);
        var mob = Math.Max(1, Math.Min(Math.Min(source.Army, (int)Math.Floor(source.Army * WarPolicy.AttackerCommitShare)), sideCap));
        source.Army -= mob;
        war.Sides.Add(new WarSide { PlayerId = joiner.Id, Mobilized = mob, SourceTerritoryId = source.Id });
        war.LastJoinAtGameTime = world.GameNow;
        world.Log("war", $"UC-07 · {joiner.Name} вступает в {war.Name} третьей стороной: мобилизовано {mob}/{sideCap}. Отсчёт 24 ч перезапущен");
        events.Add(new EngineEvent("war", $"{war.Name}: вступление третьей стороной, отсчёт перезапущен"));
    }

    // --------------------------------------------------------------- UC-08/09/13: действия игрока

    public List<EngineEvent> SendReinforcements(Guid playerId, Guid warId, Guid fromTerritoryId, int count) =>
        SendReinforcementsDetailed(playerId, warId, fromTerritoryId, count).Events;

    /// <summary>То же, что SendReinforcements, плюс фактически мобилизованное число (0 при любом отказе).</summary>
    public (int Sent, List<EngineEvent> Events) SendReinforcementsDetailed(Guid playerId, Guid warId, Guid fromTerritoryId, int count)
    {
        var events = new List<EngineEvent>();
        var world = W;
        lock (world.Gate)
        {
        var war = world.WarById(warId);
        var from = world.TerritoryById(fromTerritoryId);
        if (war is null || war.Ended || from is null || from.OwnerId != playerId) return (0, events);
        var side = war.SideOf(playerId);
        if (side is null) return (0, events);
        count = Math.Clamp(count, 0, from.Army);
        if (count <= 0)
        {
            events.Add(new EngineEvent("warn", "Нечего отправлять"));
            return (0, events);
        }

        var zone = ShapesOf(war.ZoneParts);
        var adjacent = _geo.DistanceMeters(PartsAsShapes(from), zone) <= WarPolicy.AdjacentReinforceRangeM;
        if (!adjacent && !from.HasBuilding(BuildingType.Airport))
        {
            events.Add(new EngineEvent("warn", "Территория не смежна с зоной войны (нужен аэропорт)"));
            return (0, events);
        }

        var sideCap = WarPolicy.SideTroopCap(war.ZoneAreaKm2);
        var room = sideCap - side.Mobilized;
        if (room <= 0)
        {
            events.Add(new EngineEvent("warn", $"Лимит войск в зоне «{war.Name}» достигнут: {side.Mobilized}/{sideCap}"));
            return (0, events);
        }
        var wanted = count;
        if (count > room)
        {
            count = room;
            events.Add(new EngineEvent("warn", $"Лимит зоны {sideCap}: свободно {room}, отправлено {count} из {wanted} (UC-06/08)"));
        }

        from.Army -= count;
        side.Mobilized += count;
        world.Log("war", $"UC-08 · Подкрепление в {war.Name}: +{count} солдат из «{from.Name}» → {side.Mobilized}/{sideCap} в зоне ({(adjacent ? "смежная территория" : "аэропорт")})");
        events.Add(new EngineEvent("war", $"Подкрепление отправлено: +{count} ({war.Name}) → {side.Mobilized}/{sideCap}"));
        world.Bump();
        return (count, events);
        }
    }

    public List<EngineEvent> Retreat(Guid playerId, Guid warId, int count)
    {
        var events = new List<EngineEvent>();
        var world = W;
        lock (world.Gate)
        {
        var war = world.WarById(warId);
        if (war is null || war.Ended) return events;
        var side = war.SideOf(playerId);
        if (side is null) return events;
        count = Math.Clamp(count, 0, side.Mobilized);
        if (count <= 0)
        {
            events.Add(new EngineEvent("warn", "Нет войск для отступления"));
            return events;
        }

        var survivors = (int)Math.Round(count * (1.0 - CombatPolicy.RetreatLossFactor));
        side.Mobilized -= count;
        var target =
            (world.TerritoryById(side.SourceTerritoryId) is { } src && src.OwnerId == playerId) ? src
            : NearestOwn(playerId, _geo.Centroid(ShapesOf(war.ZoneParts)));

        if (target is null)
        {
            world.Log("war", $"UC-09 · {war.Name}: отступление {world.PlayerById(playerId)?.Name} — выжившие {survivors} распущены (нет земель)");
        }
        else
        {
            var before = target.Army;
            target.Army = Math.Min(ArmyLimitOf(target), target.Army + survivors);
            survivors = target.Army - before;
            world.Log("war", $"UC-09 · {war.Name}: отступление — выведено {count}, вернулось {survivors} в «{target.Name}», потери {count - survivors}");
        }
        events.Add(new EngineEvent("war", $"Отступление: выведено {count}, вернулось {survivors} (потери {count - survivors})"));
        world.Bump();
        return events;
        }
    }

    public List<EngineEvent> TransferTroops(Guid playerId, Guid fromId, Guid toId, int count)
    {
        var events = new List<EngineEvent>();
        var world = W;
        lock (world.Gate)
        {
        var from = world.TerritoryById(fromId);
        var to = world.TerritoryById(toId);
        if (from is null || to is null || from.OwnerId != playerId || to.OwnerId != playerId || from.Id == toId) return events;
        if (!from.HasBuilding(BuildingType.Airport) && !to.HasBuilding(BuildingType.Airport))
        {
            events.Add(new EngineEvent("warn", "Переброска войск требует аэропорта на одной из территорий"));
            return events;
        }
        count = Math.Clamp(count, 0, from.Army);
        if (count <= 0)
        {
            events.Add(new EngineEvent("warn", "Нечего перебрасывать"));
            return events;
        }
        from.Army -= count;
        to.Army += count;
        world.Log("system", $"Аэропорт: переброска {count} солдат «{from.Name}» → «{to.Name}»");
        events.Add(new EngineEvent("system", $"Переброшено {count} солдат по воздуху"));
        world.Bump();
        return events;
        }
    }

    public List<EngineEvent> Build(Guid playerId, Guid territoryId, BuildingType type, GeoPoint? position = null)
    {
        var events = new List<EngineEvent>();
        var world = W;
        lock (world.Gate)
        {
        var t = world.TerritoryById(territoryId);
        if (t is null || t.OwnerId != playerId) return events;
        var spec = BuildingCatalog.All[type];
        if (t.Buildings.Count(b => b.Type == type) >= spec.MaxPerTerritory)
        {
            events.Add(new EngineEvent("warn", $"Лимит построек «{spec.NameRu}» исчерпан"));
            return events;
        }
        if (t.Army < spec.Cost)
        {
            events.Add(new EngineEvent("warn", $"Недостаточно армии для «{spec.NameRu}»: нужно {spec.Cost}, есть {t.Army}"));
            return events;
        }
        var place = position;
        if (place is not null && !_geo.CoversPoint(PartsAsShapes(t), place.Value))
        {
            events.Add(new EngineEvent("warn", $"«{spec.NameRu}» можно ставить только внутри своей земли"));
            return events;
        }
        if (place is null)
        {
            var c = _geo.Centroid(PartsAsShapes(t));
            place = c;
        }
        t.Army -= spec.Cost;
        t.Buildings.Add(new Building { Type = type, BuiltAtGameTime = world.GameNow, Position = place });
        world.Log("build", $"UC-13 · «{t.Name}»: построен {spec.NameRu} (−{spec.Cost} солдат). {spec.DescRu}");
        events.Add(new EngineEvent("build", $"{spec.NameRu} построен на «{t.Name}»"));
        world.Bump();
        return events;
        }
    }

    // --------------------------------------------------------------- UC-10/10.5/11/12/14: тик времени

    public void Tick(TimeSpan gameDelta)
    {
        var world = W;
        lock (world.Gate)
        {
        world.GameNow += gameDelta;
        _hourAccumulator += gameDelta.TotalHours;
        while (_hourAccumulator >= 1.0)
        {
            _hourAccumulator -= 1.0;
            HourStep();
        }
        // Bump только при реальном изменении мира (HourStep/мутаторы бампают сами):
        // idle-тики не должны пушить карту каждый пульс.
        }
    }

    private void HourStep()
    {
        var world = W;
        var changed = false;

        foreach (var war in world.ActiveWars.ToList())
        {
            var cyclesBefore = war.CyclesGenerated;
            while (war.NextCycleAtGameTime <= world.GameNow)
            {
                GeneratePoints(war);
                war.NextCycleAtGameTime += WarPolicy.CyclePeriod;
            }
            if (war.CyclesGenerated != cyclesBefore) changed = true;

            // UC-10.5: непосещённые точки сгорают через 12 ч игровых
            var burned = war.Points.RemoveAll(p => !p.Visited && world.GameNow - p.SpawnedAtGameTime > TimeSpan.FromHours(12));
            if (burned > 0)
            {
                world.Log("war", $"UC-10.5 · {war.Name}: сгорело {burned} непосещённых точек (12 ч)");
                changed = true;
            }

            var active = war.Sides.Where(s => s.Mobilized > 0).ToList();
            if (war.Sides.Count >= 2 && active.Count <= 1)
            {
                var last = active.FirstOrDefault();
                var winner = last?.PlayerId ?? BestSide(war).Side?.PlayerId;
                EndWar(war, winner, last != null ? "у противников не осталось войск (UC-12)" : "все стороны обескровлены", null);
                changed = true;
                continue;
            }

            var mobBefore = war.Sides.Sum(s => s.Mobilized);
            ApplyCombatHour(war);
            if (war.Sides.Sum(s => s.Mobilized) != mobBefore) changed = true;

            if (!war.Ended && world.GameNow >= war.LastJoinAtGameTime + WarPolicy.JoinRestart)
            {
                EndWar(war, BestSide(war).Side?.PlayerId, "истёк 24-часовой срок (UC-11)", null);
                changed = true;
            }
        }

        foreach (var t in world.Territories.ToList())
        {
            if (t.Army <= 0)
            {
                t.DecayDebt = 0;
                continue;
            }
            var debt = t.DecayDebt + DecayPolicy.HourlyDecay(ArmyLimitOf(t), t.HasBuilding(BuildingType.Barracks));
            var take = (int)Math.Floor(debt);
            t.DecayDebt = debt - take;
            var before = t.Army;
            t.Army = Math.Max(0, t.Army - take);
            if (t.Army != before) changed = true;
        }

        // Purge: завершённые войны живут 24 ч игровых (досье/журнал переживают по journal),
        // их Points растут каждый цикл — без удаления список Wars пухнёт всю сессию.
        if (world.Wars.RemoveAll(w => w.Ended && world.GameNow - w.EndedAtGameTime >= TimeSpan.FromHours(24)) > 0)
            changed = true;

        PruneAreaCache(world);

        _bots.Hourly(world, this, _rng);

        if (changed) world.Bump();
    }

    private void ApplyCombatHour(War war)
    {
        var world = W;
        var sides = war.Sides.Where(s => s.Mobilized > 0).ToList();
        if (sides.Count < 2) return;

        var strengths = new List<double>();
        foreach (var side in sides)
        {
            var bonus = HasFortressNearZone(side.PlayerId, war) ? CombatPolicy.FortressDefenseBonus : 0.0;
            strengths.Add(CombatPolicy.Strength(side.Mobilized, bonus));
        }
        var totalF = strengths.Sum();

        var report = new List<string>();
        for (var i = 0; i < sides.Count; i++)
        {
            var loss = CombatPolicy.HourlyLoss(sides[i].Mobilized, strengths[i], totalF);
            if (loss <= 0) continue;
            sides[i].Mobilized -= loss;
            var name = world.PlayerById(sides[i].PlayerId)?.Name ?? "?";
            report.Add($"{name} −{loss}");
        }
        if (report.Count > 0)
            world.Log("battle", $"UC-10 · {war.Name}: столкновения — {string.Join(", ", report)}");
    }

    private void GeneratePoints(War war)
    {
        var world = W;
        var sides = war.Sides.ToList();
        if (sides.Count == 0) return;

        war.CyclesGenerated++;
        // UC-10.5: у каждой стороны свой набор точек на волну
        var samples = _geo.PerimeterSample(ShapesOf(war.ZoneParts), war.PointsPerCycle * sides.Count, _rng);
        var idx = 0;
        foreach (var side in sides)
        {
            for (var i = 0; i < war.PointsPerCycle && idx < samples.Count; i++, idx++)
            {
                war.Points.Add(new WarPoint
                {
                    OwnerSidePlayerId = side.PlayerId,
                    Position = samples[idx],
                    Cycle = war.CyclesGenerated,
                    SpawnedAtGameTime = world.GameNow,
                });
            }
        }
        world.Log("war", $"UC-10.5 · {war.Name}: волна {war.CyclesGenerated} — {war.PointsPerCycle} точек у каждого ({sides.Count} стороны), сгорают через 12 ч");
    }

    private void EndWar(War war, Guid? winnerId, string reason, List<EngineEvent>? events)
    {
        var world = W;
        war.Ended = true;
        war.EndedAtGameTime = world.GameNow;
        war.WinnerId = winnerId;
        war.EndReason = reason;

        var winner = winnerId.HasValue ? world.PlayerById(winnerId.Value) : null;
        var scoreStr = SideScoreStr(war, winnerId);

        Territory? zoneHome = null;
        var ctx = world.TerritoryById(war.ContextTerritoryId);
        if (ctx is not null && winnerId.HasValue && winnerId.Value != war.ContextOwnerAtStart)
        {
            var zoneShapes = ShapesOf(war.ZoneParts);
            var remaining = _geo.Difference(PartsAsShapes(ctx), zoneShapes);
            var comps = _geo.ConnectedComponents(remaining);

            if (comps.Count == 0)
            {
                world.Territories.Remove(ctx);
                world.Log("system", $"«{ctx.Name}» поглощена победителем ({winner?.Name}) целиком");
            }
            else
            {
                var areas = comps.Select(g => _geo.AreaKm2(g)).ToList();
                for (var i = comps.Count - 1; i >= 0; i--)
                {
                    if (areas[i] * 1e6 >= MinSplitPieceM2) continue;
                    if (comps.Count == 1) break;
                    var nearest = -1;
                    var bestScore = double.MaxValue;
                    for (var j = 0; j < comps.Count; j++)
                    {
                        if (j == i) continue;
                        var bigBonus = areas[j] * 1e6 >= MinSplitPieceM2 ? 0.0 : 1e9;
                        var d = bigBonus + _geo.DistanceMeters(comps[i], comps[j]);
                        if (d < bestScore)
                        {
                            bestScore = d;
                            nearest = j;
                        }
                    }
                    if (nearest < 0) continue;
                    comps[nearest].AddRange(comps[i]);
                    areas[nearest] += areas[i];
                    comps.RemoveAt(i);
                    areas.RemoveAt(i);
                }
                if (comps.Count == 0)
                {
                    world.Territories.Remove(ctx);
                    return;
                }
                var totalArea = areas.Sum();
                var armyLeft = ctx.Army;
                var shares = areas.Select(a => (int)Math.Round(armyLeft * a / totalArea)).ToList();
                var drift = armyLeft - shares.Sum();

                ctx.Parts = ToParts(comps[0]);
                ctx.Army = shares[0];
                var biggestShare = shares[0];
                Territory? biggest = ctx;
                for (var i = 1; i < comps.Count; i++)
                {
                    var piece = new Territory
                    {
                        OwnerId = ctx.OwnerId,
                        Name = world.NextTerritoryName("Осколок"),
                        Parts = ToParts(comps[i]),
                        Army = shares[i],
                        CreatedAtGameTime = world.GameNow,
                    };
                    world.Territories.Add(piece);
                    if (shares[i] > biggestShare)
                    {
                        biggestShare = shares[i];
                        biggest = piece;
                    }
                }
                if (drift != 0 && biggest is not null) biggest.Army += drift;
                world.Log("war", $"UC-05 · «{ctx.Name}» распалась на {comps.Count} частей, армия {armyLeft} разделена по площади: {string.Join(" / ", shares)}");
                if (ctx.Parts.Count == 0) world.Territories.Remove(ctx);
            }

            var winTouched = world.TerritoriesOf(winnerId.Value)
                .Where(t => _geo.DistanceMeters(PartsAsShapes(t), zoneShapes) <= TouchToleranceM)
                .ToList();
            if (winTouched.Count > 0)
            {
                var target = winTouched.OrderByDescending(AreaKm2).First();
                var absorb = winTouched.Where(t => t.Id != target.Id).ToList();
                var merged = _geo.Union(
                    PartsAsShapes(target).Concat(zoneShapes).Concat(absorb.SelectMany(PartsAsShapes)));
                var absorbedArmy = absorb.Sum(t => t.Army);
                foreach (var other in absorb) world.Territories.Remove(other);
                target.Parts = ToParts(merged);
                target.Army += absorbedArmy;
                zoneHome = target;
                world.Log("capture", $"UC-04 · Зона войны влита в «{target.Name}» ({AreaKm2(target):0.00} км²)");
            }
            else
            {
                var t = new Territory
                {
                    OwnerId = winnerId.Value,
                    Name = world.NextTerritoryName("Трофей"),
                    Parts = ToParts(zoneShapes),
                    CreatedAtGameTime = world.GameNow,
                };
                world.Territories.Add(t);
                zoneHome = t;
            }
        }

        foreach (var side in war.Sides.Where(s => s.Mobilized > 0).ToList())
        {
            var playerId = side.PlayerId;
            var mob = side.Mobilized;
            Territory? target;
            if (playerId == winnerId && zoneHome is not null)
            {
                target = zoneHome;
                target.Army += mob;
            }
            else
            {
                var src = world.TerritoryById(side.SourceTerritoryId);
                target = (src is not null && src.OwnerId == playerId)
                    ? src
                    : NearestOwn(playerId, _geo.Centroid(ShapesOf(war.ZoneParts)));
                if (target is not null)
                {
                    var before = target.Army;
                    target.Army = Math.Min(ArmyLimitOf(target), target.Army + mob);
                    mob = target.Army - before;
                    if (mob < side.Mobilized)
                        world.Log("system", $"{world.PlayerById(playerId)?.Name}: {side.Mobilized - mob} выживших сверх лимита распущены");
                }
            }
            if (target is null)
                world.Log("system", $"{world.PlayerById(playerId)?.Name}: выжившие войска распущены (нет земель)");
            else
                world.Log("war", $"{war.Name} завершение: {world.PlayerById(playerId)?.Name} возвращает {mob} выживших в «{target.Name}»");
            side.Mobilized = 0;
        }

        world.Log("war", $"UC-11/12 · {war.Name} завершена ({reason}). Победитель: {winner?.Name ?? "—"} [{scoreStr}]. Контроль передан");
        events?.Add(new EngineEvent("war", $"{war.Name} завершена — победа: {winner?.Name ?? "—"}"));
    }

    // --------------------------------------------------------------- сервис для ботов и UI

    public void BotVisitPoints(War war, Guid playerId, int count)
    {
        lock (W.Gate)
        {
            var mine = war.Points.Where(p => p.OwnerSidePlayerId == playerId && !p.Visited).ToList();
            var n = Math.Min(Math.Max(count, 0), mine.Count);
            for (var i = 0; i < n; i++)
            {
                mine[i].Visited = true;
                war.SideOf(playerId)!.Score++;
            }
            if (n > 0)
            {
                var side = war.SideOf(playerId)!;
                var cap = WarPolicy.SideTroopCap(war.ZoneAreaKm2);
                side.Mobilized = Math.Min(cap, side.Mobilized + n * WarPolicy.PointSoldiers);
                W.Bump();
            }
        }
    }

    public List<ReinforceOption> ReinforceOptions(Guid playerId, Guid warId)
    {
        var world = W;
        lock (world.Gate)
        {
            var war = world.WarById(warId);
            var options = new List<ReinforceOption>();
            if (war is null) return options;
            var zone = ShapesOf(war.ZoneParts);
            foreach (var t in world.TerritoriesOf(playerId).Where(t => t.Army > 0))
            {
                var d = _geo.DistanceMeters(PartsAsShapes(t), zone);
                options.Add(new ReinforceOption(t.Id, t.Name, t.Army, d, d <= WarPolicy.AdjacentReinforceRangeM, t.HasBuilding(BuildingType.Airport)));
            }
            return options.OrderBy(o => o.DistanceM).ToList();
        }
    }

    /// <summary>UC-13: свои территории с местом в гарнизоне — цели переброски по воздуху (источник исключён).</summary>
    public List<TransferOption> TransferOptions(Guid playerId, Guid fromTerritoryId)
    {
        var world = W;
        lock (world.Gate)
        {
            var options = new List<TransferOption>();
            foreach (var t in world.TerritoriesOf(playerId))
            {
                if (t.Id == fromTerritoryId) continue;
                var limit = ArmyLimitOf(t);
                if (t.Army >= limit) continue;
                options.Add(new TransferOption(t.Id, t.Name, t.Army, limit, t.HasBuilding(BuildingType.Airport)));
            }
            return options.OrderBy(o => o.Name, StringComparer.OrdinalIgnoreCase).ToList();
        }
    }

    public double WarZoneKm2(Guid warId) =>
        W.WarById(warId) is { } w ? _geo.AreaKm2(ShapesOf(w.ZoneParts)) : 0;

    // --------------------------------------------------------------- хелперы

    public List<GeoShape> PartsAsShapes(Territory t) =>
        t.Parts.Select(p => new GeoShape(p.Exterior, p.Holes)).ToList();

    private List<GeoShape> ShapesOf(List<TerritoryPart> parts) =>
        parts.Select(p => new GeoShape(p.Exterior, p.Holes)).ToList();

    private List<TerritoryPart> ToParts(IEnumerable<GeoShape> shapes) => shapes
        .Where(s => s.Exterior.Count >= 3)
        .Select(s => new TerritoryPart { Exterior = s.Exterior.ToList(), Holes = s.Holes.Select(h => h.ToList()).ToList() })
        .ToList();

    public double AreaKm2(Territory t) => CachedGeo(t).Area;

    public int ArmyLimitOf(Territory t) => CachedGeo(t).Limit;

    private (List<TerritoryPart> Parts, double Area, int Limit) CachedGeo(Territory t)
    {
        if (_areaCache.TryGetValue(t.Id, out var hit) && ReferenceEquals(hit.Parts, t.Parts))
            return hit;
        var area = _geo.AreaKm2(PartsAsShapes(t));
        var entry = (t.Parts, area, ArmyPolicy.ArmyLimitFor(area));
        _areaCache[t.Id] = entry;
        return entry;
    }

    // Убираем записи удалённых территорий (слияние/распад) — чистим раз в игровой час.
    private void PruneAreaCache(World world)
    {
        if (_areaCache.Count <= world.Territories.Count) return;
        var live = new HashSet<Guid>();
        foreach (var t in world.Territories) live.Add(t.Id);
        foreach (var id in _areaCache.Keys.ToList())
            if (!live.Contains(id)) _areaCache.Remove(id);
    }

    // площадь реального пересечения зон (м²): площадь a минус площадь a∖b;
    // в отличие от OverlapOrTouch голое касание границ даёт 0
    private double OverlapAreaM2(List<GeoShape> a, List<GeoShape> b)
    {
        if (a.Count == 0 || b.Count == 0) return 0;
        var rest = _geo.AreaKm2(a) - _geo.AreaKm2(_geo.Difference(a, b));
        return Math.Max(0, rest * 1e6);
    }

    public int WarSideCapOf(War war) => WarPolicy.SideTroopCap(war.ZoneAreaKm2);

    private Territory? OwnTerritoryCovering(Guid playerId, GeoPoint p) =>
        W.Territories.FirstOrDefault(t => t.OwnerId == playerId && _geo.CoversPoint(PartsAsShapes(t), p));

    private Territory? LargestOwn(Guid playerId) =>
        W.TerritoriesOf(playerId).OrderByDescending(AreaKm2).FirstOrDefault();

    private Territory? NearestOwn(Guid playerId, GeoPoint p)
    {
        var probe = GeoShape.Simple(new List<GeoPoint> { p, p, p });
        return W.TerritoriesOf(playerId)
            .OrderBy(t => _geo.DistanceMeters(new[] { probe }, PartsAsShapes(t)))
            .FirstOrDefault();
    }

    private Territory? PickCommitSource(Guid playerId, List<GeoShape> zone, bool includeEmptySource = false)
    {
        var owned = W.TerritoriesOf(playerId)
            .Where(t => includeEmptySource || t.Army > 0)
            .ToList();
        var adjacent = owned
            .Where(t => _geo.DistanceMeters(PartsAsShapes(t), zone) <= WarPolicy.AdjacentReinforceRangeM)
            .OrderByDescending(ArmyLimitOf)
            .FirstOrDefault();
        return adjacent ?? owned.OrderByDescending(t => t.Army).FirstOrDefault();
    }

    private bool HasFortressNearZone(Guid playerId, War war)
    {
        var zone = ShapesOf(war.ZoneParts);
        return W.TerritoriesOf(playerId)
            .Any(t => t.HasBuilding(BuildingType.Fortress) &&
                      _geo.DistanceMeters(PartsAsShapes(t), zone) <= FortressRadiusM);
    }

    private (WarSide? Side, double H, double S, double C) BestSide(War war)
    {
        WarSide? best = null;
        var bestC = double.MinValue;
        double bh = 0, bs = 0;
        foreach (var side in war.Sides)
        {
            var (h, s, c) = SideScore(war, side);
            if (!(c > bestC)) continue;
            bestC = c;
            best = side;
            bh = h;
            bs = s;
        }
        return (best, bh, bs, bestC);
    }

    private (double H, double S, double C) SideScore(War war, WarSide side)
    {
        var possible = Math.Max(1, war.PointsPerCycle * Math.Max(1, war.CyclesGenerated));
        var myPts = side.Score; // UC-10.5: личные посещённые точки
        var all = war.Sides.Sum(s => s.Mobilized);
        return ControlPolicy.Score(myPts, possible, side.Mobilized, all);
    }

    private string SideScoreStr(War war, Guid? playerId)
    {
        if (playerId is null) return "C=—";
        var side = war.SideOf(playerId.Value);
        if (side is null) return "C=—";
        var (h, s, c) = SideScore(war, side);
        return $"C={c:0.00} · H={h:0.00} · S={s:0.00}";
    }
}
