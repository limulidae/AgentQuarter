cask "agent-quarter" do
  arch arm: "arm64", intel: "x64"

  version "0.3.3"

  on_arm do
    sha256 "5f336b4c2be893e00d583c219b32161e40167869ae22a8ba9f59c450554ef9db"
  end
  on_intel do
    sha256 "e253982ef937d9605c8d6a2a01087620a3d1403f6f5088b8be67e551da324af7"
  end

  url "https://github.com/limulidae/agent-quarter/releases/download/v#{version}/AgentQuarter-#{version}-darwin-#{arch}.zip",
      verified: "github.com/limulidae/agent-quarter/"
  name "Agent Quarter"
  desc "Virtual office for your AI company, running on your own computer"
  homepage "https://limulidae.github.io/agent-quarter/"

  livecheck do
    url :url
    strategy :github_latest
  end

  depends_on macos: :big_sur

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
