cask "agent-quarter" do
  arch arm: "arm64", intel: "x64"

  version "0.3.4"
  sha256 arm:   "4632f7b5fdf3448861ee2667794cdbe0364d0c637ffa6a07ca890e5a7ba97fed",
         intel: "c9d10c0976799cc1a761307ead79478962f32e4e10408f6bead5a14752384ffd"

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
