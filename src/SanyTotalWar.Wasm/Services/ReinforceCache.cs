namespace SanyTotalWar.Wasm.Services;

using SanyTotalWar.Application;

/// <summary>
/// Кэш NTS-сканов ReinforceOptions по (warId, worldVersion): один скан на войну
/// на версию мира — карточки досье и старт драга переиспользуют одни и те же
/// результаты вместо пересчёта каждый пульс/каждый mousedown.
/// </summary>
public sealed class ReinforceCache
{
    private readonly Dictionary<Guid, (long Version, List<ReinforceOption> Options)> _opts = new();

    public List<ReinforceOption> Options(GameEngine engine, Guid playerId, Guid warId, long version)
    {
        if (_opts.TryGetValue(warId, out var hit) && hit.Version == version) return hit.Options;
        var opts = engine.ReinforceOptions(playerId, warId);
        _opts[warId] = (version, opts);
        return opts;
    }

    /// <summary>Пары (война, опция) по активным войнам фронта — из закешированных опций.</summary>
    public List<(WarVm War, ReinforceOption Option)> Scan(GameEngine engine, Guid playerId, FrontVm front)
    {
        var pairs = new List<(WarVm, ReinforceOption)>();
        foreach (var war in FrontReinforcement.ActiveWars(front))
            foreach (var o in Options(engine, playerId, war.Id, front.WorldVersion))
                pairs.Add((war, o));
        return pairs;
    }

    /// <summary>Сброс кэша для исчезнувших войн (prune/migration).</summary>
    public void Prune(HashSet<Guid> liveWarIds)
    {
        foreach (var id in _opts.Keys.ToList())
            if (!liveWarIds.Contains(id)) _opts.Remove(id);
    }
}
