# LucidCode — Easy Guide

**For people who just want to use it, not study how it works.**

> Think of LucidCode as a helper sitting inside your computer. You open a folder, tell it what you want in plain words, and it reads your files, makes the changes, checks them, and tells you what it did.

![Easy demo: open a folder, ask for a simple form, and see the finished file](demo.gif)

[Watch the full video](Lucicode.mp4) · [Detailed guide](README.md) · [Professional guide](PROFESSIONAL-README.md)

---

## What can it actually do?

| You say | LucidCode does |
| --- | --- |
| "Explain this project to me" | Reads the files and explains them in simple words |
| "Make a simple contact form" | Creates the file, writes the design, and shows you the result |
| "Fix this error" | Looks at the error, changes the file, and tries again |
| "Write a README for this project" | Creates a clean guide for your project |
| "Check if everything still works" | Runs the project's checks and reports the result |

You do not need to write code yourself. You only need to describe what you want.

---

## Before you start (only 3 things)

1. **A computer** — Windows, macOS, or Linux.
2. **Node.js** — a small program LucidCode needs to run from source. Install it from `nodejs.org` if you plan to run from source. If you use the ready-made installer, you can skip this.
3. **An AI service with a key** — LucidCode needs somewhere to "think". Usually this is a local service called `9router`. The **API key** is just a password that lets the app use that service. Your project files stay on your computer.

---

## Install it

### The easy way (installer)

1. Download the installer (`LucidCode-Setup-1.0.1.exe` on Windows).
2. Double-click it.
3. Choose **Only for me** and click **Next**.
4. Click **Install**, wait a little, then click **Finish**.

### If you are running from source

Open a terminal (a black/blue command window) in the project folder and type these two lines, one after the other:

```text
npm install
npm start
```

That is all. The app will open.

---

## Your first 5 minutes

1. **Open a project folder.** On the welcome screen, click **Open a project folder** and choose the folder you want to work in.
2. **Add your key.** Press `Ctrl + ,` (on Mac, `Cmd + ,`) to open **Settings → Connection**. Paste your API key there.
3. **Test it.** Click **Test connection**. If it says connected/online, click **Save settings**.
4. **Ask something easy first.** In the message box at the bottom, type:

   > `Hi! Explain what this folder contains.`

5. **Press Enter.** Watch the replies appear. When it asks permission, read the small message and choose what feels right.

That is the whole idea. Everything else is just asking better questions.

---

## When it asks you a question

LucidCode will sometimes show a box asking whether it may change a file or run a command.

| Button | What it means |
| --- | --- |
| **Allow once** | Yes, but ask me again next time |
| **Always allow** | Yes, and stop asking for this kind of action |
| **Deny** | No, do not do it |

**Tip:** Use **Allow once** until you feel comfortable. Use **Always allow** only in folders you trust.

---

## Good first prompts (copy any of these)

- `Read this folder and tell me what this project does in simple words.`
- `Create a simple contact form with name, email, and message. Save it as form.html.`
- `Find the mistake in this project and fix it. Tell me what you changed.`
- `Write a short README that explains how to run this project.`
- `Run the checks and tell me if everything is okay.`

The more clearly you describe the result you want, the better the answer.

---

## Where are my files?

In your own folder. LucidCode reads and writes files **only inside the folder you opened**. It cannot wander around your computer on its own.

Your chat history and settings are saved locally too. The only outside connection is the AI service you set up yourself — there is no hidden tracking.

---

## Small words you will see

| Word | Plain meaning |
| --- | --- |
| **Workspace** | The folder you opened in LucidCode |
| **Model** | The AI brain you chose to talk to |
| **Session** | One chat. You can have several, like separate conversations |
| **Tool** | A small action LucidCode can do, like read a file or run a command |
| **Step** | One piece of work. Big tasks are done in several steps (up to 30 by default) |
| **API key** | The password for your AI service |
| **Approval** | Your "yes, go ahead" before LucidCode changes something |

---

## If something does not work

| Problem | What to try |
| --- | --- |
| It says **Disconnected** | Start your AI service, or click **Start** in LucidCode, then check that the sidebar shows online |
| It says **could not authenticate (401)** | Your key is wrong or expired. Copy a fresh one into **Settings → Connection** |
| It does not answer | Check that a model is selected, then try sending the message again |
| It asks permission too many times | Choose **Always allow** for a folder you trust |
| A task stops after 30 steps | Tell it: `continue`, or raise **maxSteps** in Settings |
| A command seems stuck | Click **Stop** |

---

## Want to know more?

- [Full README with all details](README.md)
- [Professional README](PROFESSIONAL-README.md)
- [Original screen recording](Lucicode.mp4)
- [Deep technical diagrams](docs/ARCHITECTURE.md)

**LucidCode** · version 1.0.1 · developed by Aniketh Dey · MIT license
