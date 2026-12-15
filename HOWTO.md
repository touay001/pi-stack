# HOWTO — skills

How to add, select and manage skills with pi-stack. For *why* skills are selected per
project instead of loaded wholesale, see README §8.

Three pieces make it work:

| Piece | Where | Role |
|---|---|---|
| Registry | `~/.agents/skills/<name>/SKILL.md` | every skill you have; nothing here is active by itself |
| Selection | `<project>/.skills` | which registry skills a project wants |
| Switch | `"skills": ["!**"]` in `~/.pi/agent/settings.json` | turns off pi's own "load every skill, everywhere" |

You need all three. On its own, pi loads every skill it finds in `~/.pi/agent/skills`
*and* `~/.agents/skills` into every session, and `.skills` cannot switch that off. With
270 skills in `~/.pi/agent/skills`, a session sent a 59,611-token request before the first
message.

## 1. One-time setup

`scripts/install.sh` and INSTALL.md §5 do this for you. To check it, or do it by hand:

```sh
mkdir -p ~/.agents/skills
node -e 'const fs=require("fs"),p=process.env.HOME+"/.pi/agent/settings.json";const s=JSON.parse(fs.readFileSync(p,"utf8"));if(!("skills"in s))s.skills=["!**"];fs.writeFileSync(p,JSON.stringify(s,null,2)+"\n");'
grep -A1 '"skills"' ~/.pi/agent/settings.json      # "skills": ["!**"]
```

The one-liner leaves an existing `skills` list alone.

## 2. Add a skill to the registry

A skill is a folder with a `SKILL.md` whose frontmatter carries a `description` (required)
and optionally a `name` (defaults to the folder name):

```
~/.agents/skills/pdf/SKILL.md
```

```markdown
---
name: pdf
description: Work with PDF files — extract text, fill forms, merge pages.
---
# PDF
…instructions the model reads when it uses the skill…
```

Copy a folder in, write your own, or use any tool that produces that layout. Symlinks to
folders kept elsewhere work too — the target must be readable by whoever installs (a
link into another user's home silently resolves as an unknown skill). A skill without a
`description` is ignored. Adding a
skill changes nothing until a project selects it.

## 3. Select skills for a project

Create `.skills` in the project root and commit it — it records intent, not machine state:

```
# one skill, by exact name
pdf
# every matching skill
bailian-*
# a profile (see section 4)
@salesforce
# remove some of what is listed above
!education-cloud-*
```

Lines apply top to bottom: names and globs add, `@profile` expands, `!pattern` subtracts.
Blank lines and `#` comments are ignored. `# pdf` is a comment, not a disabled entry — to
turn a skill off, delete its line.

- The selection is resolved at every session start and injected as a `[PROJECT SKILLS]`
  block: name, description and path only, roughly 200 tokens per skill. The model reads
  `SKILL.md` when a task matches.
- At most 60 skills per project; the rest are dropped with a warning.
- A project without `.skills` gets no registry skills.
- Names pi already loads itself (`~/.pi/agent/skills`, `<project>/.pi/skills`) are
  skipped, so they are not listed twice.

To see what is selected, run `/skills` in a session, or ask the model to use the `skills`
tool — `list` searches the registry and marks the current selection with `*`.

Changed `.skills` mid-session? Ask the model to run `skills reload`; it applies from the
next model call. A new session picks it up automatically.

## 4. Profiles

A profile is a named group of patterns. Keep it out of the repository because it is
machine-specific: `~/.config/pi_context/skill-profiles.json`

```json
{
  "salesforce": ["dx-*", "bailian-*"]
}
```

Use it with `@salesforce` in `.skills`.

## 5. Keep a skill on in every project

Add it to the `skills` list in `settings.json`:

```json
"skills": ["!**", "+~/.agents/skills/find-skills"]
```

Putting it in `~/.pi/agent/skills` does the same, less explicitly — and it counts against
the context of every session, in every project.

## 6. Remove a skill

- From one project: delete its line in `.skills`, then `skills reload`.
- Everywhere: delete it from the registry. Check `.skills` files for names that now
  resolve to nothing: `grep -rn "<name>" --include=.skills .`
- To get pi's default back (load everything it finds): delete the `skills` key from
  `settings.json`.

## 7. If something looks wrong

| Symptom | Cause | Fix |
|---|---|---|
| Every skill shows up in every session | Skills sit in `~/.pi/agent/skills`, or the `skills` switch is missing | Move them to `~/.agents/skills`; apply section 1 |
| `.skills` entries change nothing | The `skills` switch is missing, so pi loads the whole registry regardless | Apply section 1 |
| `unknown skill "x"` | Not in the registry, or its frontmatter `name` differs from the folder name | Ask for `skills list x` |
| `unknown profile "@x"` | Not in `skill-profiles.json` | Section 4 |
| No skills in a project | No `.skills` there | Section 3 |

To see exactly what a session carries, ask it to list the names in its
`<available_skills>` block.
