namespace SanyTotalWar.Wasm.Services;

using SanyTotalWar.Application;

/// <summary>
/// Подкрепление на фронт: отправленное число бойцов делится между войнами фронта
/// пропорционально площади боевой зоны каждой войны (largest remainder).
/// Дистрибуция живёт в Wasm-проекте: по одному вызову Engine.SendReinforcements на войну.
/// </summary>
public static class FrontReinforcement
{
    /// <summary>Единственный источник правды про «территория может подкрепить эту войну» (UC-08).</summary>
    public static bool CanReach(ReinforceOption o) => o.Adjacent || o.HasAirport;

    /// <summary>Активные войны фронта: игрок в стороне, война не завершена.</summary>
    public static IEnumerable<WarVm> ActiveWars(FrontVm front) =>
        front.Members.Where(m => m.IAmSide && !m.Ended);

    /// <summary>
    /// Один проход по движку: все пары (война, опция) для активных войн фронта.
    /// Options/превью/отправка выводятся из этого же скана — предикаты больше не дублируются.
    /// </summary>
    public static List<(WarVm War, ReinforceOption Option)> Scan(GameEngine engine, Guid playerId, FrontVm front)
    {
        var pairs = new List<(WarVm, ReinforceOption)>();
        foreach (var war in ActiveWars(front))
            foreach (var o in engine.ReinforceOptions(playerId, war.Id))
                pairs.Add((war, o));
        return pairs;
    }

    /// <summary>
    /// Слияние скана в список территорий фронта: Army/HasAirport — свойства территории,
    /// DistanceM — минимум по войнам, Adjacent — ИЛИ по войнам; только достижимые (CanReach) территории.
    /// Сортировка по дистанции.
    /// </summary>
    public static List<ReinforceOption> Merge(IEnumerable<(WarVm War, ReinforceOption Option)> scan)
    {
        var merged = new Dictionary<Guid, (string Name, int Army, double DistanceM, bool Adjacent, bool HasAirport)>();
        foreach (var (_, o) in scan)
        {
            if (!CanReach(o)) continue;
            if (merged.TryGetValue(o.TerritoryId, out var e))
                merged[o.TerritoryId] = (e.Name, e.Army, Math.Min(e.DistanceM, o.DistanceM), e.Adjacent || o.Adjacent, e.HasAirport || o.HasAirport);
            else
                merged[o.TerritoryId] = (o.Name, o.Army, o.DistanceM, o.Adjacent, o.HasAirport);
        }
        return merged
            .Select(kv => new ReinforceOption(kv.Key, kv.Value.Name, kv.Value.Army, kv.Value.DistanceM, kv.Value.Adjacent, kv.Value.HasAirport))
            .OrderBy(o => o.DistanceM)
            .ToList();
    }

    /// <summary>Территории, откуда можно подкрепить хотя бы одну активную войну фронта.</summary>
    public static List<ReinforceOption> Options(GameEngine engine, Guid playerId, FrontVm front) =>
        Merge(Scan(engine, playerId, front));

    /// <summary>Автовыбор источника: Merge уже отфильтровал недостижимые и отсортировал по дистанции — берём ближайшую.</summary>
    public static ReinforceOption? PickSource(List<ReinforceOption> merged) => merged.FirstOrDefault();

    /// <summary>Доли пропорционально ZoneKm2 (largest remainder), сумма ровно равна total; нулевые доли не создаются.</summary>
    public static Dictionary<Guid, int> SplitByArea(IReadOnlyList<WarVm> feasibleWars, int total)
    {
        var result = new Dictionary<Guid, int>();
        if (feasibleWars is null || feasibleWars.Count == 0 || total <= 0) return result;

        var n = feasibleWars.Count;
        var weights = feasibleWars.Select(w => Math.Max(0, w.ZoneKm2)).ToList();
        var sum = weights.Sum();
        var shares = new int[n];

        if (sum <= 0)
        {
            var baseShare = total / n;
            var rem = total % n;
            for (var i = 0; i < n; i++) shares[i] = baseShare + (i < rem ? 1 : 0);
        }
        else
        {
            var allocated = 0;
            var remainders = new (int Index, double Frac)[n];
            for (var i = 0; i < n; i++)
            {
                var exact = (double)total * weights[i] / sum;
                shares[i] = (int)Math.Floor(exact);
                allocated += shares[i];
                remainders[i] = (i, exact - shares[i]);
            }
            foreach (var (index, _) in remainders.OrderByDescending(r => r.Frac).ThenBy(r => r.Index).Take(total - allocated))
                shares[index]++;
        }

        for (var i = 0; i < n; i++)
            if (shares[i] > 0) result[feasibleWars[i].Id] = shares[i];
        return result;
    }

    /// <summary>Общий формат доли «война +N»: превью фронта и итоговый тост не должны расходиться.</summary>
    public static string FormatShare(WarVm war, int share) => $"{war.Name} +{share}";

    /// <summary>
    /// Отправка подкрепления на фронт: суммарный toast идёт первым (PushToasts показывает только первые 4 события),
    /// далее — все события движка по каждой войне. Sent — фактически мобилизовано (кламп по лимиту зоны).
    /// </summary>
    public static (int Sent, List<EngineEvent> Events) SendToFront(GameEngine engine, Guid playerId, FrontVm front, Guid fromTerritoryId, int count)
    {
        var events = new List<EngineEvent>();
        if (!ActiveWars(front).Any())
        {
            events.Add(new EngineEvent("warn", "На фронте нет активных войн"));
            return (0, events);
        }

        var feasible = new List<WarVm>();
        ReinforceOption? src = null;
        foreach (var (war, o) in Scan(engine, playerId, front))
        {
            if (o.TerritoryId != fromTerritoryId || !CanReach(o)) continue;
            feasible.Add(war);
            src ??= o;
        }
        if (feasible.Count == 0)
        {
            events.Add(new EngineEvent("warn", "Территория не смежна с зонами войн фронта (нужен аэропорт)"));
            return (0, events);
        }

        var clamped = Math.Min(count, src!.Army);
        if (clamped <= 0)
        {
            events.Add(new EngineEvent("warn", "Нечего отправлять"));
            return (0, events);
        }

        var engineEvents = new List<EngineEvent>();
        var parts = new List<string>();
        var sent = 0;
        var shares = SplitByArea(feasible, clamped);
        foreach (var war in feasible)
        {
            if (!shares.TryGetValue(war.Id, out var share)) continue;
            // движок сам клампит долю по лимиту зоны и возвращает фактически отправленное (UC-08)
            var (sentN, evs) = engine.SendReinforcementsDetailed(playerId, war.Id, fromTerritoryId, share);
            engineEvents.AddRange(evs);
            if (sentN > 0)
            {
                sent += sentN;
                parts.Add(FormatShare(war, sentN));
            }
        }

        if (sent <= 0)
        {
            events.Add(new EngineEvent("warn", "Подкрепление не отправлено"));
            events.AddRange(engineEvents);
            return (0, events);
        }

        events.Add(new EngineEvent("war", $"Подкрепление на фронт: +{sent} ({string.Join(", ", parts)})"));
        events.AddRange(engineEvents);
        return (sent, events);
    }
}
