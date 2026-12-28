cask "agent-quarter" do
  arch arm: "arm64", intel: "x64"

  version "0.4.1"
  sha256 arm:   "4136ddb0092d0c376242b962d495fbc512dcc635304cae2294631fcff3161c1e",
         intel: "9bdc8a15b32c6448fa41690d5d3ebfe3bf5d2c06767eeeb6a10ca4da338da6f6"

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
