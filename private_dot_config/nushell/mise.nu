def "parse vars" [] {
  $in | from csv --noheaders --no-infer | rename 'op' 'name' 'value'
}

def --env "update-env" [] {
  for $var in $in {
    if $var.op == "set" {
      if ($var.name =~ '(?i)^path$') {
        $env.PATH = ($var.value | split row (char esep))
      } else {
        load-env {($var.name): $var.value}
      }
    } else if $var.op == "hide" {
      try { hide-env $var.name }
    }
  }
}
export-env {
  let deactivation_ops = if "__MISE_DIFF" in $env {
    try {
      with-env { MISE_SHELL: "nu", __MISE_RESET: "1" } { ^"/usr/bin/mise" deactivate }
      | parse vars
      | where name != "__MISE_ORIG_PATH"
    } catch {
      []
    }
  } else {
    []
  }
  $deactivation_ops | update-env
  $env.__MISE_ORIG_PATH = r#'/usr/local/cuda-13.0/bin:/home/abel/.cargo/bin:/home/abel/.local/share/npm/bin:/home/abel/.dotnet:/home/abel/.local/share/mise/shims:/home/abel/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/games:/usr/local/games:/usr/lib/wsl/lib:/mnt/c/Program Files/NVIDIA GPU Computing Toolkit/CUDA/v13.5/bin/x64:/mnt/c/Program Files/NVIDIA GPU Computing Toolkit/CUDA/v13.5/bin:/mnt/c/Program Files/NVIDIA GPU Computing Toolkit/CUDA/v13.4/bin/x64:/mnt/c/Program Files/NVIDIA GPU Computing Toolkit/CUDA/v13.4/bin:/mnt/c/Program Files/NVIDIA GPU Computing Toolkit/CUDA/v13.3/bin/x64:/mnt/c/Program Files/NVIDIA GPU Computing Toolkit/CUDA/v13.3/bin:/mnt/c/Program Files/NVIDIA GPU Computing Toolkit/CUDA/v13.2/bin/x64:/mnt/c/Program Files/NVIDIA GPU Computing Toolkit/CUDA/v13.2/bin:/mnt/c/Program Files/NVIDIA GPU Computing Toolkit/CUDA/v13.1/bin/x64:/mnt/c/Program Files/NVIDIA GPU Computing Toolkit/CUDA/v13.1/bin:/mnt/c/Program Files/NVIDIA GPU Computing Toolkit/CUDA/v13.0/bin/x64:/mnt/c/Program Files/NVIDIA GPU Computing Toolkit/CUDA/v13.0/bin:/mnt/c/WINDOWS/system32:/mnt/c/WINDOWS:/mnt/c/WINDOWS/System32/Wbem:/mnt/c/WINDOWS/System32/WindowsPowerShell/v1.0/:/mnt/c/WINDOWS/System32/OpenSSH/:/mnt/c/Program Files (x86)/NVIDIA Corporation/PhysX/Common:/mnt/c/Program Files/NVIDIA Corporation/NVIDIA App/NvDLISR:/mnt/c/Program Files/Tailscale/:/mnt/c/Program Files (x86)/Windows Kits/10/Windows Performance Toolkit/:/mnt/c/Program Files/PuTTY/:/mnt/c/Program Files/NVIDIA Corporation/Nsight Compute 2026.4.0/:/mnt/c/Program Files/WSL/:/mnt/d/Applications/Scoop/apps/starship/current:/mnt/d/Applications/Scoop/apps/postgresql/current/bin:/mnt/d/Applications/Scoop/apps/openssl/current/bin:/mnt/d/Applications/Scoop/apps/nodejs/current/bin:/mnt/d/Applications/Scoop/apps/nodejs/current:/mnt/d/Applications/Scoop/apps/llvm/current/bin:/mnt/d/Applications/Scoop/apps/rustup/current/.cargo/bin:/mnt/d/Applications/Scoop/apps/python/current/Scripts:/mnt/d/Applications/Scoop/apps/python/current:/mnt/c/Users/zhanzimo/AppData/Local/Programs/DeepSeek Harness/resources/runtime/cli/bin:/mnt/d/Applications/Scoop/apps/latex/current/texmfs/install/miktex/bin/x64:/mnt/d/Applications/Scoop/apps/gcc/current/bin:/mnt/d/Applications/Scoop/shims:/mnt/d/Applications/Custom_Program/Tools/bin:/mnt/c/Users/zhanzimo/AppData/Local/Microsoft/WindowsApps:/mnt/c/Users/zhanzimo/AppData/Local/Programs/Microsoft VS Code/bin:/mnt/c/Users/zhanzimo/.lmstudio/bin:/mnt/c/Users/zhanzimo/AppData/Local/witsy:/mnt/c/Users/zhanzimo/.local/bin:/mnt/c/Users/zhanzimo/AppData/Local/Programs/Gram/bin:/mnt/c/Users/zhanzimo/AppData/Local/Programs/Microsoft VS Code/bin/copilot-shim'#
$env.PATH = (r#'/home/abel/.local/share/mise/shims:/usr/local/cuda-13.0/bin:/home/abel/.cargo/bin:/home/abel/.local/share/npm/bin:/home/abel/.dotnet:/home/abel/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/games:/usr/local/games:/usr/lib/wsl/lib:/mnt/c/Program Files/NVIDIA GPU Computing Toolkit/CUDA/v13.5/bin/x64:/mnt/c/Program Files/NVIDIA GPU Computing Toolkit/CUDA/v13.5/bin:/mnt/c/Program Files/NVIDIA GPU Computing Toolkit/CUDA/v13.4/bin/x64:/mnt/c/Program Files/NVIDIA GPU Computing Toolkit/CUDA/v13.4/bin:/mnt/c/Program Files/NVIDIA GPU Computing Toolkit/CUDA/v13.3/bin/x64:/mnt/c/Program Files/NVIDIA GPU Computing Toolkit/CUDA/v13.3/bin:/mnt/c/Program Files/NVIDIA GPU Computing Toolkit/CUDA/v13.2/bin/x64:/mnt/c/Program Files/NVIDIA GPU Computing Toolkit/CUDA/v13.2/bin:/mnt/c/Program Files/NVIDIA GPU Computing Toolkit/CUDA/v13.1/bin/x64:/mnt/c/Program Files/NVIDIA GPU Computing Toolkit/CUDA/v13.1/bin:/mnt/c/Program Files/NVIDIA GPU Computing Toolkit/CUDA/v13.0/bin/x64:/mnt/c/Program Files/NVIDIA GPU Computing Toolkit/CUDA/v13.0/bin:/mnt/c/WINDOWS/system32:/mnt/c/WINDOWS:/mnt/c/WINDOWS/System32/Wbem:/mnt/c/WINDOWS/System32/WindowsPowerShell/v1.0/:/mnt/c/WINDOWS/System32/OpenSSH/:/mnt/c/Program Files (x86)/NVIDIA Corporation/PhysX/Common:/mnt/c/Program Files/NVIDIA Corporation/NVIDIA App/NvDLISR:/mnt/c/Program Files/Tailscale/:/mnt/c/Program Files (x86)/Windows Kits/10/Windows Performance Toolkit/:/mnt/c/Program Files/PuTTY/:/mnt/c/Program Files/NVIDIA Corporation/Nsight Compute 2026.4.0/:/mnt/c/Program Files/WSL/:/mnt/d/Applications/Scoop/apps/starship/current:/mnt/d/Applications/Scoop/apps/postgresql/current/bin:/mnt/d/Applications/Scoop/apps/openssl/current/bin:/mnt/d/Applications/Scoop/apps/nodejs/current/bin:/mnt/d/Applications/Scoop/apps/nodejs/current:/mnt/d/Applications/Scoop/apps/llvm/current/bin:/mnt/d/Applications/Scoop/apps/rustup/current/.cargo/bin:/mnt/d/Applications/Scoop/apps/python/current/Scripts:/mnt/d/Applications/Scoop/apps/python/current:/mnt/c/Users/zhanzimo/AppData/Local/Programs/DeepSeek Harness/resources/runtime/cli/bin:/mnt/d/Applications/Scoop/apps/latex/current/texmfs/install/miktex/bin/x64:/mnt/d/Applications/Scoop/apps/gcc/current/bin:/mnt/d/Applications/Scoop/shims:/mnt/d/Applications/Custom_Program/Tools/bin:/mnt/c/Users/zhanzimo/AppData/Local/Microsoft/WindowsApps:/mnt/c/Users/zhanzimo/AppData/Local/Programs/Microsoft VS Code/bin:/mnt/c/Users/zhanzimo/.lmstudio/bin:/mnt/c/Users/zhanzimo/AppData/Local/witsy:/mnt/c/Users/zhanzimo/.local/bin:/mnt/c/Users/zhanzimo/AppData/Local/Programs/Gram/bin:/mnt/c/Users/zhanzimo/AppData/Local/Programs/Microsoft VS Code/bin/copilot-shim'# | split row (char esep))

  $env.MISE_SHELL = "nu"
  let mise_hook = {
    condition: { "MISE_SHELL" in $env }
    code: { mise_hook }
  }
  add-hook hooks.pre_prompt $mise_hook
  add-hook hooks.env_change.PWD $mise_hook
}

def --env add-hook [field: cell-path new_hook: any] {
  let field = $field | split cell-path | update optional true | into cell-path
  let old_config = $env.config? | default {}
  let old_hooks = $old_config | get $field | default []
  $env.config = ($old_config | upsert $field ($old_hooks ++ [$new_hook]))
}

# `main` is a Nushell command, so the external completer that `mise completion nu`
# installs never sees `mise <Tab>`. Ask mise for the candidates instead.
def "nu-complete mise" [context: string] {
  let out = (try { ^"/usr/bin/mise" __complete_word__ --shell nu --line $context | complete } catch { null })
  if $out == null or $out.exit_code != 0 { return null }
  let marker = "\u{1}"
  let lines = ($out.stdout | lines | where {|l| $l != "" })
  let wants_paths = ($lines | any {|l| $l | str starts-with $marker })
  let candidates = (
    $lines
    | where {|l| not ($l | str starts-with $marker) }
    | each {|l|
      let parts = ($l | split row (char tab))
      {
        value: ($parts | get 0)
        description: (if ($parts | length) > 1 { $parts | get 1 } else { "" })
      }
    }
  )
  if ($candidates | is-empty) and $wants_paths { null } else { $candidates }
}

export def --env --wrapped main [command?: string@"nu-complete mise", --help, ...rest: string@"nu-complete mise"] {
  let commands = ["deactivate", "shell", "sh"]

  if ($command == null) {
    ^"/usr/bin/mise"
  } else if ($command == "activate") {
    $env.MISE_SHELL = "nu"
  } else if ($command in $commands) {
    ^"/usr/bin/mise" $command ...$rest
    | parse vars
    | update-env
  } else {
    ^"/usr/bin/mise" $command ...$rest
  }
}

def --env mise_hook [] {
  ^"/usr/bin/mise" hook-env -s nu
    | parse vars
    | update-env
}

