cask "agent-quarter" do
  arch arm: "arm64", intel: "x64"

  version "0.4.0"
  sha256 arm:   "cd3b70c60b37d217d43434e3ba403724b4da6b6169fe63f676b09ed71d212e16",
         intel: "1a9b943b90afe7d07fd974f5ed4755d313cb85f553e72ae0273cc4a1915cd23f"

  url "https://github.com/limulidae/agent-quarter/releases/download/v#{version}/AgentQuarter-#{version}-darwin-#{arch}.zip",
      verified: "github.com/limulidae/agent-quarter/"
  name "Agent Quarter"
  desc "Virtual office for your AI company, running on your own computer"
  homepage "https://limulidae.github.io/agent-quarter/"

  livecheck do
    url :url
    strategy :github_latest
  end

  depends_on :macos

  app "Agent Quarter/Agent Quarter.app"

  zap trash: [
    "~/Library/Application Support/AgentQuarter",
    "~/Library/Preferences/com.agentquarter.app.plist",
  ]

  caveats <<~EOS
    Agent Quarter is not signed with a paid Apple certificate yet,
    so macOS Gatekeeper will ask on first open. This cask does not
    remove the quarantine flag for you. On macOS 15 or newer, open
    System Settings > Privacy & Security and click "Open Anyway";
    on older macOS, right-click "Agent Quarter.app" > Open > Open.
    You only do this once.

    Your company data lives in
    ~/Library/Application Support/AgentQuarter and is not touched
    by upgrades or uninstalls (only `brew uninstall --zap` removes it).
  EOS
end
