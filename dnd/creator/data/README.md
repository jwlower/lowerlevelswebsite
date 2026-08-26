# The rules database

Everything the character creator knows. The app is a static site with no
backend, so these thirteen files *are* the database — a clone without this
folder will load and then fail on the first lookup.

**This repository must stay private.** These files contain the complete rules
text of the books they were extracted from, not just the freely licensed SRD
subset.

## What each file holds

| File | Entries | What it is |
|---|---|---|
| `rules.json` | — | **Hand-authored.** Abilities, the skill list, proficiency bonus and XP by level, ability-score methods, alignments, sizes, currencies, the creation steps. |
| `meta.json` | — | Build manifest: tier, per-file counts, source books, generation date. |
| `species.json` | 160 | Species, their traits, lineages and the choices each offers. |
| `classes.json` | 30 | Classes with every level's features, subclasses, class tables, starting equipment, multiclassing rules. Carries the extracted `resource` and `expertise` data. |
| `backgrounds.json` | 161 | Backgrounds, their ability spreads, granted feats, proficiencies and kits. |
| `feats.json` | 276 | Feats of every category, with their mechanical grants (abilities, saves, skills, spells, languages). |
| `optional-features.json` | 213 | Fighting styles, invocations, metamagic, manoeuvres, artificer infusions. |
| `equipment.json` | 1,137 | All mundane gear: weapons, armour, tools, adventuring gear, packs with their contents, and item *groups* such as "Holy Symbol". |
| `magic-items.json` | 5,396 | One-off magic items, plus every generated enchantment/base-item pairing ("+1 Longsword"). Generated entries carry the base item's full profile. |
| `magic-variants.json` | 214 | The enchantment templates the pairings are generated from ("+1 Weapon", "Flame Tongue"), each knowing what it applies to. |
| `spells.json` | 936 | Spells with casting time, range, components, duration, class lists and summoned-creature references. |
| `creatures.json` | 223 | Only what a *player* needs: companions, summons and wild shape forms. Not a bestiary. |
| `reference.json` | 725 | The glossary: skills, senses, conditions, diseases, languages, actions, variant rules, weapon properties, **weapon masteries** and item groups. |

## Regenerating

Twelve of the thirteen are rebuilt from a [5etools](https://5e.tools) data
directory:

```bash
node tools/extract-5etools.mjs --src "<path>/5etools-src/data" --out dnd/creator/data --tier full
```

`rules.json` is **not** regenerated. It is written by hand and the extractor
never touches it, so it survives a rebuild — and would be gone for good if this
folder were ever deleted without being committed.

## Notes for future rebuilds

A few things in these files are not present in the source data and are derived
by the extractor. If a rebuild ever seems to lose behaviour, these are the
places to look:

- **`classes[].levels[].features[].resource`** — limited uses and which rest
  restores them, read out of the feature's prose and the class table column.
  Deliberately conservative: a feature must describe *expending and regaining
  uses*, or it is not treated as a resource.
- **`classes[].levels[].features[].expertise`** — how much Expertise a feature
  grants and which skills it may be spent on.
- **`equipment[].packContents`** — what is inside an adventuring pack, so packs
  can be unpacked into their contents.
- **`equipment[].isGroup` / `members`** — categories such as "Holy Symbol" that
  kits refer to as though they were items.
- **`magicVariants[].appliesTo` / `baseCount` / `baseItemNames`** — computed
  from the pairings each template actually produced, so the reference can list
  "+1 Weapon" once instead of fifty-three times.
- **`magicItems[]` generated entries** inherit the base item's weapon category,
  properties, mastery, versatile damage and range. Without that a +1 Longsword
  is not a weapon you are proficient with.

## Size

Built from 43 books. About 10 MB, dominated by `magic-items.json` at 4 MB. That is comfortable for
git, but the files are minified single-line JSON, so any rebuild rewrites them
whole and each commit stores a fresh copy. If the history ever gets heavy, the
fix is to rebuild only when the source data actually changes rather than as part
of ordinary work.
