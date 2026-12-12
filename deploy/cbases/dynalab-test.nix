# DynaLab test deployment (https://test.cbases.com/upsidemd) as NixOS system services.
# Copy to /etc/nixos/services/dynalab-test.nix and add it to the flake's modules.
# Unlike the systemd *user* units, these start at boot and keep running without a login session.
{ pkgs, ... }:

let
  user = "catbase";
  home = "/home/${user}";
  repo = "${home}/projects/DynaLab";
  state = "${home}/.local/share/dynalab-test";
in
{
  systemd.services.dynalab-test-site = {
    description = "DynaLab test site (Studio + control plane) on 127.0.0.1:8787";
    wantedBy = [ "multi-user.target" ];
    wants = [ "network-online.target" ];
    after = [ "network-online.target" ];
    environment.PYTHONUNBUFFERED = "1";
    serviceConfig = {
      User = user;
      Group = "users";
      WorkingDirectory = repo;
      EnvironmentFile = "${home}/.config/dynalab/test.env"; # secrets, mode 600, outside the repo
      ExecStart = "${state}/venv/bin/uvicorn deploy.cbases.site:app --host 127.0.0.1 --port 8787 --proxy-headers --forwarded-allow-ips 127.0.0.1 --no-server-header";
      Restart = "on-failure";
      RestartSec = 3;
      # Bound the blast radius of a public test box.
      MemoryMax = "6G";
      TasksMax = 256;
      NoNewPrivileges = true;
      PrivateTmp = true;
      ProtectSystem = "full";
    };
  };

  systemd.services.dynalab-test-tunnel = {
    description = "Cloudflare Tunnel (dashboard-managed) for test.cbases.com -> 127.0.0.1:8787";
    wantedBy = [ "multi-user.target" ];
    wants = [ "network-online.target" "dynalab-test-site.service" ];
    after = [ "network-online.target" "dynalab-test-site.service" ];
    serviceConfig = {
      User = user;
      Group = "users";
      ExecStart = "${pkgs.cloudflared}/bin/cloudflared tunnel --no-autoupdate run --token-file ${home}/.cloudflared/dynalab-test.token";
      Restart = "on-failure";
      RestartSec = 5;
      NoNewPrivileges = true;
      PrivateTmp = true;
      ProtectSystem = "full";
    };
  };
}
