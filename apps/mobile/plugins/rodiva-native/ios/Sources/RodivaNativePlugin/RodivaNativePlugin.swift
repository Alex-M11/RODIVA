import Foundation
import UIKit
import QuickLook
import Capacitor

/// Нативні можливості RODIVA на iPhone та iPad, яких немає у WKWebView:
/// друк сторінки, збереження й надсилання файлів (системне меню «Поділитися»: «Зберегти у Файли»,
/// AirDrop, пошта, друк), перегляд файлу (Quick Look), зовнішні посилання й запити до сервера RODIVA коледжу.
/// Озвучування тексту WKWebView має своє (speechSynthesis), тому тут його немає.
@objc(RodivaNativePlugin)
public class RodivaNativePlugin: CAPPlugin, CAPBridgedPlugin, QLPreviewControllerDataSource, QLPreviewControllerDelegate {
    public let identifier = "RodivaNativePlugin"
    public let jsName = "RodivaNative"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "print", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "saveFile", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "shareFile", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openFile", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openUrl", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "httpRequest", returnType: CAPPluginReturnPromise)
    ]

    private var previewURL: URL?

    // MARK: друк

    @objc func print(_ call: CAPPluginCall) {
        let name = call.getString("name") ?? "RODIVA"
        DispatchQueue.main.async {
            guard let webView = self.bridge?.webView else {
                call.reject("Сторінка недоступна для друку")
                return
            }
            let info = UIPrintInfo(dictionary: nil)
            info.outputType = .general
            info.jobName = name
            let printer = UIPrintInteractionController.shared
            printer.printInfo = info
            printer.printFormatter = webView.viewPrintFormatter()
            let done: UIPrintInteractionController.CompletionHandler = { _, completed, error in
                if let error = error {
                    call.reject("Не вдалося надрукувати: \(error.localizedDescription)")
                } else {
                    call.resolve(["completed": completed])
                }
            }
            if UIDevice.current.userInterfaceIdiom == .pad {
                printer.present(from: self.anchorRect(in: webView), in: webView, animated: true, completionHandler: done)
            } else {
                printer.present(animated: true, completionHandler: done)
            }
        }
    }

    // MARK: файли

    /// Завантаження з RODIVA (звіти, резервна копія, календар): меню «Поділитися» з «Зберегти у Файли».
    @objc func saveFile(_ call: CAPPluginCall) {
        shareFile(call)
    }

    @objc func shareFile(_ call: CAPPluginCall) {
        guard let url = writeTemp(call) else { return }
        DispatchQueue.main.async {
            guard let vc = self.bridge?.viewController, let webView = self.bridge?.webView else {
                call.reject("Немає вікна застосунку")
                return
            }
            let sheet = UIActivityViewController(activityItems: [url], applicationActivities: nil)
            sheet.completionWithItemsHandler = { _, completed, _, error in
                if let error = error {
                    call.reject("Не вдалося зберегти файл: \(error.localizedDescription)")
                } else {
                    call.resolve(["saved": completed, "shared": completed])
                }
            }
            if let popover = sheet.popoverPresentationController {
                popover.sourceView = webView
                popover.sourceRect = self.anchorRect(in: webView)
                popover.permittedArrowDirections = []
            }
            vc.present(sheet, animated: true)
        }
    }

    /// Переглянути файл (фото, PDF, таблицю) у Quick Look — звідти його можна й надіслати.
    @objc func openFile(_ call: CAPPluginCall) {
        guard let url = writeTemp(call) else { return }
        DispatchQueue.main.async {
            guard let vc = self.bridge?.viewController else {
                call.reject("Немає вікна застосунку")
                return
            }
            if !QLPreviewController.canPreview(url as NSURL) {
                self.shareFile(call)
                return
            }
            self.previewURL = url
            let preview = QLPreviewController()
            preview.dataSource = self
            preview.delegate = self
            vc.present(preview, animated: true)
            call.resolve()
        }
    }

    public func numberOfPreviewItems(in controller: QLPreviewController) -> Int {
        return previewURL == nil ? 0 : 1
    }

    public func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem {
        return (previewURL ?? URL(fileURLWithPath: "/")) as NSURL
    }

    private func writeTemp(_ call: CAPPluginCall) -> URL? {
        guard let base64 = call.getString("data"), let data = Data(base64Encoded: base64, options: .ignoreUnknownCharacters) else {
            call.reject("Немає даних файлу")
            return nil
        }
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("rodiva-share", isDirectory: true)
        do {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            // старі тимчасові файли більше не потрібні
            let old = (try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
            for f in old {
                let modified = (try? f.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? Date()
                if Date().timeIntervalSince(modified) > 24 * 3600 { try? FileManager.default.removeItem(at: f) }
            }
            let url = dir.appendingPathComponent(safeName(call.getString("name")))
            try data.write(to: url, options: .atomic)
            return url
        } catch {
            call.reject("Не вдалося підготувати файл: \(error.localizedDescription)")
            return nil
        }
    }

    private func safeName(_ name: String?) -> String {
        let bad = CharacterSet(charactersIn: "/\\:*?\"<>|").union(.controlCharacters)
        let clean = (name ?? "").components(separatedBy: bad).joined(separator: "-").trimmingCharacters(in: .whitespaces)
        return clean.isEmpty ? "RODIVA" : clean
    }

    private func anchorRect(in view: UIView) -> CGRect {
        return CGRect(x: view.bounds.midX, y: view.bounds.midY, width: 1, height: 1)
    }

    // MARK: зовнішні посилання

    @objc func openUrl(_ call: CAPPluginCall) {
        guard let raw = call.getString("url"), let url = URL(string: raw) else {
            call.reject("Немає адреси")
            return
        }
        // лише звичайні зовнішні посилання — не схеми інших програм чи файли застосунку
        guard let scheme = url.scheme?.lowercased(), ["http", "https", "mailto", "tel", "sms", "maps"].contains(scheme) else {
            call.reject("Це посилання RODIVA не відкриває")
            return
        }
        DispatchQueue.main.async {
            UIApplication.shared.open(url, options: [:]) { ok in
                if ok {
                    call.resolve()
                } else {
                    call.reject("Немає програми, яка відкриє це посилання")
                }
            }
        }
    }

    // MARK: сервер коледжу

    /// Окрема сесія без автоматичних cookie й кешу: сесію RODIVA веде сам застосунок (standalone/src/bridge.ts).
    private lazy var http: URLSession = {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.httpShouldSetCookies = false
        cfg.httpCookieAcceptPolicy = .never
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        return URLSession(configuration: cfg)
    }()

    /// HTTP-запит до сервера RODIVA (тіло запиту й відповіді — base64). Сертифікат RODIVA коледжу iOS приймає,
    /// якщо його встановлено й дозволено: Параметри → Загальні → Про пристрій → Довіра сертифікатам.
    @objc func httpRequest(_ call: CAPPluginCall) {
        guard let raw = call.getString("url"), let url = URL(string: raw), url.scheme == "https" else {
            call.reject("Потрібна адреса https://")
            return
        }
        var req = URLRequest(url: url)
        req.httpMethod = call.getString("method") ?? "GET"
        req.httpShouldHandleCookies = false
        req.timeoutInterval = Double(call.getInt("timeout") ?? 30000) / 1000
        for (k, v) in call.getObject("headers") ?? [:] {
            if let value = v as? String { req.setValue(value, forHTTPHeaderField: k) }
        }
        if let body = call.getString("body") {
            req.httpBody = Data(base64Encoded: body, options: .ignoreUnknownCharacters)
        }
        http.dataTask(with: req) { data, response, error in
            if let error = error {
                call.reject(error.localizedDescription, "NETWORK")
                return
            }
            guard let res = response as? HTTPURLResponse else {
                call.reject("Сервер не відповів", "NETWORK")
                return
            }
            var headers: [String: Any] = [:]
            for (k, v) in res.allHeaderFields {
                guard let key = (k as? String)?.lowercased(), key != "set-cookie" else { continue }
                headers[key] = "\(v)"
            }
            // Set-Cookie: iOS зливає кілька заголовків в один — розбираємо й віддаємо окремими рядками
            if let fields = res.allHeaderFields as? [String: String], let url = res.url {
                var lines: [String] = HTTPCookie.cookies(withResponseHeaderFields: fields, for: url).map { c in
                    var line = "\(c.name)=\(c.value); Path=\(c.path)"
                    if let exp = c.expiresDate { line += "; Max-Age=\(max(0, Int(exp.timeIntervalSinceNow)))" }
                    return line
                }
                // видалення cookie (Max-Age=0) iOS у список не повертає — передаємо явно
                let rawCookie = fields.first { $0.key.lowercased() == "set-cookie" }?.value ?? ""
                if let rx = try? NSRegularExpression(pattern: "(?:^|,\\s*)([A-Za-z0-9_\\-]+)=[^;,]*;[^,]*?[Mm]ax-[Aa]ge=0") {
                    for m in rx.matches(in: rawCookie, range: NSRange(rawCookie.startIndex..., in: rawCookie)) {
                        if let r = Range(m.range(at: 1), in: rawCookie) { lines.append("\(rawCookie[r])=; Max-Age=0") }
                    }
                }
                if !lines.isEmpty { headers["set-cookie"] = lines }
            }
            call.resolve(["status": res.statusCode, "headers": headers, "body": (data ?? Data()).base64EncodedString()])
        }.resume()
    }
}
