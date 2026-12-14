---
name: explainer-artifact
description: Build or update an artifact that teaches the user something they must understand to act on, such as a pull request, a system, an incident, a plan, or an unfamiliar technology. Tabs carry the top-down story and a 101 for each new concept, Excalidraw diagrams show the mechanism, and code and reading links back every claim. The artifact stays current as the work moves. Use when the user asks for an artifact or page to understand, learn, or be taught something, says they are new to a technology, asks to explain a PR or system top to bottom, or asks to add to, trim, or update such an artifact.
---

# Explainer artifact

The reader is the user, and they need to understand the subject well enough to act on it: start working, make a decision, or answer their lead's questions.
Judge every part of the page by whether it gets them there.

## 1. Start from what exists

Search the user's artifacts for one on the same subject or work stream before making a new one.
If one covers it, add a tab or section there; start a new artifact only for a separate subject.
Say which you chose, in one line.

Title a new artifact `Area: Topic Kind`, such as `Kubernetes: Networking 101` or `Payments: Refund Retry Incident`.
Area is the system or work stream the page belongs to; reuse an area from the user's existing titles when one fits.
Kind is one of Guide (how a system works), 101 (a technology from scratch), Plan, PR, Incident, Board (a live view), Log, or Reference.

## 2. Research first

- Read the real sources: the code, the PR diff and description, linked tickets, configs, logs, and the official docs of each technology involved.
- Every claim traces to a source. Mark anything you could not verify as an inference, on the page, where it is stated.
- Pitch it at the level the user gives ("new to Kubernetes", "I write C++, go deep"). With no level given, assume a capable engineer who is new to this system.
- When the user says it is urgent, publish the big-picture tab first, then add the rest.

## 3. Structure

- **Tabs**, routed on the URL hash as the pages guide describes, so any tab can be linked.
- **First tab: the big picture.** What this is, why it exists, and how it works top to bottom, with one overview diagram. End it with what the user has to do or decide, if anything.
- **A 101 tab for each technology or term the user is new to.** Explain it plainly first, then how this project uses it, then 2-4 reading links, official docs first.
- **Work with several PRs** gets a tab per PR and a table of the order they land in, with status.
- **Proposals and plans** get their own tab, apart from the explanation of what exists today.
- **Lists of fixes run in order of impact.** Pre-existing problems unrelated to the task go last, under their own heading. Never lead with them.
- Use a section instead of a tab when the content explains one thing that already lives on a tab.

## 4. Diagrams

Draw every diagram with the `excalidraw` skill.
Prefer several focused diagrams to one crowded one: a complex piece of wiring or workflow gets its own.
Put each diagram next to the text it explains.

## 5. Code and reading

- Link each file the explanation leans on, at the line, as a permalink at a commit when the repo is on a code host.
- Show what triggers the code (the pipeline, schedule, event, or command), not only the code.
- Reading links go to official docs and specs; skip blog posts unless they are the best source.

## 6. No slop

- Cut whatever the reader would not miss: restated points, generic background, numbers that inform no decision, and options already dropped (one line saying they were considered is enough).
- When the page gets cluttered, delete before you shorten.
- Before each publish, check that every fact still matches the code and the latest decisions.

## 7. Publish and keep it current

- Follow the artifact server's guide for page mechanics and design: it is a page made to be studied, not a document.
- Bake the content into the page. If it must load data, show a clear error after a timeout, never a loading message that can sit forever.
- Give the link with the hash of the tab that answers the user's question.
- Whenever the work changes what the page says (a new PR, a decision, a test result, a status change), update the artifact in the same turn and say what changed. Do not wait to be asked.
- Keep a status section current: what is done, what is next, open questions, and the PR order. A fresh agent should be able to pick up the work from the artifact alone.
- When the user asks where the page covers something, answer with the link to that tab. If it is not covered, add it.
- With no artifact tool available, write the page as one self-contained HTML file and give its path.
