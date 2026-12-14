// Run from the Together directory with: swift macos/install-icon.swift
import AppKit

let launcher = FileManager.default.homeDirectoryForCurrentUser
    .appendingPathComponent("Desktop/Запустить Together.command")
let icon = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .appendingPathComponent("Together.icns")
guard FileManager.default.isExecutableFile(atPath: launcher.path),
      try launcher.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true,
      let image = NSImage(contentsOf: icon), image.isValid else {
    print("Проверь ярлык на рабочем столе и файл Together.icns.")
    exit(1)
}
guard NSWorkspace.shared.setIcon(image, forFile: launcher.path, options: []) else {
    print("Не удалось установить иконку Together.")
    exit(1)
}
print("Иконка установлена для \(launcher.lastPathComponent).")
