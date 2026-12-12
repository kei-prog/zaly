process.title = "zaly"

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  if (argv[0] === "--acp-broker-serve") {
    const { runAcpBrokerCli } = await import("./acp/broker.ts")
    await runAcpBrokerCli(argv.slice(1))
    return
  }
  const [{ runMain }, { mainCommand }] = await Promise.all([import("citty"), import("./cli.ts")])
  await runMain(mainCommand(), { rawArgs: [...argv] })
}
