namespace SanyTotalWar.Wasm.Services;

using SanyTotalWar.Application.Abstractions;
using SanyTotalWar.Application.Models;
using SanyTotalWar.Domain;
using SanyTotalWar.Domain.Entities;

/// <summary>
/// Presentation-only: войны игрока, чьи спорные зоны касаются или пересекаются,
/// показываются как один фронт. Внутри это по-прежнему отдельные войны.
/// </summary>
public static class WarFronts
{
    public static List<List<War>> GroupPlayerWars(World world, IGeometryService geo, Guid playerId)
    {
        var wars = world.ActiveWars.Where(w => w.IsParticipant(playerId)).ToList();
        var n = wars.Count;
        if (n == 0) return new List<List<War>>();

        var shapes = wars
            .Select(w => w.ZoneParts
                .Select(p => new GeoShape(p.Exterior, p.Holes))
                .ToList())
            .ToList();

        var adj = new bool[n, n];
        for (var i = 0; i < n; i++)
        {
            for (var j = i + 1; j < n; j++)
            {
                if (!geo.OverlapOrTouch(shapes[i], shapes[j])) continue;
                adj[i, j] = true;
                adj[j, i] = true;
            }
        }

        var visited = new bool[n];
        var groups = new List<List<War>>();
        for (var i = 0; i < n; i++)
        {
            if (visited[i]) continue;
            var memberIdx = new List<int> { i };
            visited[i] = true;
            for (var head = 0; head < memberIdx.Count; head++)
            {
                var v = memberIdx[head];
                for (var j = 0; j < n; j++)
                {
                    if (!adj[v, j] || visited[j]) continue;
                    visited[j] = true;
                    memberIdx.Add(j);
                }
            }

            groups.Add(memberIdx
                .OrderBy(idx => wars[idx].StartedAtGameTime)
                .ThenBy(idx => wars[idx].Id)
                .Select(idx => wars[idx])
                .ToList());
        }

        groups.Sort((a, b) => b[0].StartedAtGameTime.CompareTo(a[0].StartedAtGameTime));
        return groups;
    }
}
