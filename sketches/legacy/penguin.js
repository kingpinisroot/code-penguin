#!/usr/bin/env node

/**
 * Penguin Agent Harness - v1.0.0
 * The Ultimate Agent Harness for Linux Ubuntu x64
 */

import { Command } from "commander";
import chalk from "chalk";
import ora from "ora";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const program = new Command();

program
  .name("penguin")
  .description("Penguin - The Ultimate Agent Harness for Linux Ubuntu x64")
  .version("1.0.0");

program
  .command("init")
  .description("Initialize Penguin workspace")
  .option("-w, --workspace <path>", "Workspace directory path")
  .option("-p, --profile <name>", "Profile name")
  .action(async (options) => {
    const spinner = ora("Initializing Penguin workspace...").start();
    const workspace = options.workspace || path.join(process.env.HOME, ".penguin");
    const profile = options.profile || "default";
    
    try {
      const dirs = ["sessions", "tasks", "plugins", "profiles", "cache"];
      for (const dir of dirs) {
        const dirPath = path.join(workspace, dir);
        await fs.promises.mkdir(dirPath, { recursive: true });
      }
      
      const profilePath = path.join(workspace, "profiles", profile);
      await fs.promises.mkdir(profilePath, { recursive: true });
      
      const defaultConfig = {
        name: profile,
        model: "deepseek-chat",
        maxTokens: 4000,
        temperature: 0.7,
        tools: { bash: true, subagent: true, file: true, schedule: true, goal: true }
      };
      
      await fs.promises.writeFile(
        path.join(profilePath, "config.json"),
        JSON.stringify(defaultConfig, null, 2)
      );
      
      spinner.succeed(chalk.green("Penguin workspace initialized successfully!"));
      console.log(chalk.blue("Workspace: " + workspace));
    } catch (error) {
      spinner.fail(chalk.red("Failed to initialize workspace"));
      console.error(error.message);
      process.exit(1);
    }
  });

program
  .command("run")
  .description("Run a Penguin session")
  .option("-i, --input <text>", "Initial input prompt")
  .option("-g, --goal <goal>", "Set goal for session")
  .action((options) => {
    console.log(chalk.cyan("
Penguino Agent Harness v1.0.0"));
    if (options.input) console.log(chalk.green("Task: " + options.input));
    if (options.goal) console.log(chalk.yellow("Goal: " + options.goal));
  });

program.parse();

export { program };
