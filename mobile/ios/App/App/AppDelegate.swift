import UIKit
import WebKit
import Security
import UniformTypeIdentifiers
import UserNotifications
import BackgroundTasks
import CryptoKit
import AVFoundation

// MARK: - Keychain-backed mTLS & Server Configuration Store

final class MiloMtlsStore {
    static let shared = MiloMtlsStore()

    private let lock = NSLock()
    private let service = miloMtlsKeychainService()
    private let keyCaDer = "ca_cert_der"
    private let keyP12Data = "client_p12_data"
    private let keyP12Password = "client_p12_password"
    private let keyServerUrl = "server_url"
    private let keyPairPendingUrl = "pair_pending_url"

    private var cachedCaCert: SecCertificate?
    private var cachedIdentity: SecIdentity?
    private var cachedChain: [SecCertificate] = []
    private var cachedServerURL: URL?

    var isConfigured: Bool {
        return serverURL != nil && readData(account: keyCaDer) != nil && readData(account: keyP12Data) != nil
    }

    var serverURL: URL? {
        lock.lock()
        if let cached = cachedServerURL {
            lock.unlock()
            return cached
        }
        lock.unlock()

        guard let str = readString(account: keyServerUrl), let url = URL(string: str) else { return nil }
        lock.lock()
        cachedServerURL = url
        lock.unlock()
        return url
    }

    var launchURL: URL? {
        if let pending = readString(account: keyPairPendingUrl), let url = URL(string: pending) {
            deleteItem(account: keyPairPendingUrl)
            return url
        }
        return serverURL
    }

    /// Auto-imports an optional bundled profile (`milo-bundled.mobileconfig`) on first launch.
    @discardableResult
    func importBundledProfileIfNeeded() -> URL? {
        if isConfigured {
            return launchURL
        }
        let bundledURL = Bundle.main.url(forResource: "milo-bundled", withExtension: "mobileconfig")
            ?? Bundle.main.urls(forResourcesWithExtension: "mobileconfig", subdirectory: nil)?.first
        guard let url = bundledURL,
              let data = try? Data(contentsOf: url),
              let imported = try? importMobileConfigData(data) else {
            return nil
        }
        return imported
    }

    /// Pre-loads Keychain mTLS identity & Root CA on a background queue before WebView TLS starts.
    func prewarm() {
        DispatchQueue.global(qos: .userInitiated).async {
            _ = self.importBundledProfileIfNeeded()
            _ = self.serverURL
            _ = self.caCertificate()
            _ = self.clientCredential()
        }
    }

    func caCertificate() -> SecCertificate? {
        lock.lock()
        if let cached = cachedCaCert {
            lock.unlock()
            return cached
        }
        lock.unlock()

        guard let der = readData(account: keyCaDer),
              let cert = SecCertificateCreateWithData(nil, der as CFData) else {
            return nil
        }

        lock.lock()
        cachedCaCert = cert
        lock.unlock()
        return cert
    }

    func clientCredential() -> URLCredential? {
        lock.lock()
        if let id = cachedIdentity {
            let chain = cachedChain
            lock.unlock()
            return URLCredential(identity: id, certificates: chain, persistence: .forSession)
        }
        lock.unlock()

        guard let p12 = readData(account: keyP12Data) else { return nil }
        let password = readString(account: keyP12Password) ?? ""
        let options: [String: Any] = [kSecImportExportPassphrase as String: password]
        var rawItems: CFArray?
        let status = SecPKCS12Import(p12 as CFData, options as CFDictionary, &rawItems)
        guard status == errSecSuccess,
              let items = rawItems as? [[String: Any]],
              let first = items.first,
              let identityRef = first[kSecImportItemIdentity as String] else {
            return nil
        }
        let identity = identityRef as! SecIdentity
        let chain = (first[kSecImportItemCertChain as String] as? [SecCertificate]) ?? []

        lock.lock()
        cachedIdentity = identity
        cachedChain = chain
        lock.unlock()
        return URLCredential(identity: identity, certificates: chain, persistence: .forSession)
    }

    func importMobileConfig(from fileURL: URL) throws -> URL {
        let accessed = fileURL.startAccessingSecurityScopedResource()
        defer {
            if accessed { fileURL.stopAccessingSecurityScopedResource() }
        }
        let data = try Data(contentsOf: fileURL)
        return try importMobileConfigData(data)
    }

    func importMobileConfigData(_ data: Data) throws -> URL {
        let plistObj = try PropertyListSerialization.propertyList(from: data, options: [], format: nil)
        guard let root = plistObj as? [String: Any],
              let payloads = root["PayloadContent"] as? [[String: Any]] else {
            throw NSError(domain: "MiloMtls", code: 1, userInfo: [NSLocalizedDescriptionKey: "Invalid .mobileconfig profile format."])
        }

        var caDer: Data?
        var p12Data: Data?
        var p12Password = ""
        var rawWebUrl: String?

        for payload in payloads {
            guard let type = payload["PayloadType"] as? String else { continue }
            if type == "com.apple.security.root", let content = payload["PayloadContent"] as? Data {
                caDer = content
            } else if type == "com.apple.security.pkcs12", let content = payload["PayloadContent"] as? Data {
                p12Data = content
                p12Password = (payload["Password"] as? String) ?? ""
            } else if type == "com.apple.webClip.managed", let urlStr = payload["URL"] as? String {
                rawWebUrl = urlStr
            }
        }

        guard let ca = caDer, SecCertificateCreateWithData(nil, ca as CFData) != nil else {
            throw NSError(domain: "MiloMtls", code: 2, userInfo: [NSLocalizedDescriptionKey: "Root CA certificate not found in profile."])
        }
        guard let p12 = p12Data else {
            throw NSError(domain: "MiloMtls", code: 3, userInfo: [NSLocalizedDescriptionKey: "Client certificate (.p12) not found in profile."])
        }

        // Validate PKCS#12 before persisting
        let testOpts: [String: Any] = [kSecImportExportPassphrase as String: p12Password]
        var testItems: CFArray?
        guard SecPKCS12Import(p12 as CFData, testOpts as CFDictionary, &testItems) == errSecSuccess else {
            throw NSError(domain: "MiloMtls", code: 4, userInfo: [NSLocalizedDescriptionKey: "Could not decrypt client certificate (.p12)."])
        }

        guard let fullUrlStr = rawWebUrl,
              let parsedFull = URL(string: fullUrlStr),
              var comps = URLComponents(url: parsedFull, resolvingAgainstBaseURL: false) else {
            throw NSError(domain: "MiloMtls", code: 5, userInfo: [NSLocalizedDescriptionKey: "Server URL not found in profile."])
        }
        comps.fragment = nil
        let cleanBase = comps.url ?? parsedFull

        saveData(ca, account: keyCaDer)
        saveData(p12, account: keyP12Data)
        saveString(p12Password, account: keyP12Password)
        saveString(cleanBase.absoluteString, account: keyServerUrl)
        saveString(fullUrlStr, account: keyPairPendingUrl)

        lock.lock()
        cachedCaCert = nil
        cachedIdentity = nil
        cachedChain = []
        cachedServerURL = cleanBase
        lock.unlock()
        return parsedFull
    }

    func reset() {
        deleteItem(account: keyCaDer)
        deleteItem(account: keyP12Data)
        deleteItem(account: keyP12Password)
        deleteItem(account: keyServerUrl)
        deleteItem(account: keyPairPendingUrl)
        lock.lock()
        cachedCaCert = nil
        cachedIdentity = nil
        cachedChain = []
        cachedServerURL = nil
        lock.unlock()
    }

    func evaluateServerTrust(_ serverTrust: SecTrust, host: String) -> Bool {
        guard let ca = caCertificate() else { return false }
        let policy = SecPolicyCreateSSL(true, host as CFString)
        SecTrustSetPolicies(serverTrust, policy)
        SecTrustSetAnchorCertificates(serverTrust, [ca] as CFArray)
        SecTrustSetAnchorCertificatesOnly(serverTrust, true)
        var error: CFError?
        return SecTrustEvaluateWithError(serverTrust, &error)
    }

    func handleAuthChallenge(
        _ challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        let method = challenge.protectionSpace.authenticationMethod
        if method == NSURLAuthenticationMethodServerTrust,
           let trust = challenge.protectionSpace.serverTrust {
            let host = challenge.protectionSpace.host
            if let serverHost = serverURL?.host, host == serverHost {
                if evaluateServerTrust(trust, host: host) {
                    completionHandler(.useCredential, URLCredential(trust: trust))
                    return
                }
                completionHandler(.cancelAuthenticationChallenge, nil)
                return
            }
            completionHandler(.performDefaultHandling, nil)
            return
        }

        if method == NSURLAuthenticationMethodClientCertificate {
            if let cred = clientCredential() {
                completionHandler(.useCredential, cred)
                return
            }
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }

        completionHandler(.performDefaultHandling, nil)
    }

    private func saveData(_ data: Data, account: String) {
        deleteItem(account: account)
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        ]
        SecItemAdd(query as CFDictionary, nil)
    }

    private func readData(account: String) -> Data? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]
        var result: AnyObject?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess else {
            return nil
        }
        return result as? Data
    }

    private func saveString(_ value: String, account: String) {
        if let data = value.data(using: .utf8) {
            saveData(data, account: account)
        }
    }

    private func readString(account: String) -> String? {
        guard let data = readData(account: account) else { return nil }
        return String(data: data, encoding: .utf8)
    }

    private func deleteItem(account: String) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account
        ]
        SecItemDelete(query as CFDictionary)
    }
}

// MARK: - Native URLSession Delegate for Background mTLS Polling

final class MiloMtlsURLSessionDelegate: NSObject, URLSessionDelegate {
    func urlSession(
        _ session: URLSession,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        MiloMtlsStore.shared.handleAuthChallenge(challenge, completionHandler: completionHandler)
    }
}

// MARK: - Low-Latency Pre-Warmed Native Taptic Engine

final class MiloHapticsEngine {
    static let shared = MiloHapticsEngine()

    private let lightImpact = UIImpactFeedbackGenerator(style: .light)
    private let mediumImpact = UIImpactFeedbackGenerator(style: .medium)
    private let heavyImpact = UIImpactFeedbackGenerator(style: .heavy)
    private let softImpact = UIImpactFeedbackGenerator(style: .soft)
    private let selectionGenerator = UISelectionFeedbackGenerator()
    private let notificationGenerator = UINotificationFeedbackGenerator()
    private var selecting = false

    func prepareAll() {
        DispatchQueue.main.async {
            self.lightImpact.prepare()
            self.softImpact.prepare()
            self.selectionGenerator.prepare()
            self.notificationGenerator.prepare()
        }
    }

    func beginSelection() {
        DispatchQueue.main.async {
            self.selecting = true
            self.selectionGenerator.prepare()
        }
    }

    func selectionChanged() {
        DispatchQueue.main.async {
            self.selectionGenerator.selectionChanged()
            self.selectionGenerator.prepare()
        }
    }

    func endSelection() {
        DispatchQueue.main.async {
            self.selecting = false
        }
    }

    func trigger(_ kind: String) {
        DispatchQueue.main.async {
            let spec = resolveMiloHaptic(kind, self.selecting)
            if spec.suppressed { return }
            switch spec.channel {
            case "selection":
                self.selectionGenerator.selectionChanged()
                self.selectionGenerator.prepare()
            case "soft":
                self.softImpact.impactOccurred(intensity: CGFloat(spec.intensity))
                self.softImpact.prepare()
            case "light":
                if spec.intensity < 1.0 {
                    self.lightImpact.impactOccurred(intensity: CGFloat(spec.intensity))
                } else {
                    self.lightImpact.impactOccurred()
                }
                self.lightImpact.prepare()
            case "notif_success":
                self.notificationGenerator.notificationOccurred(.success)
                self.notificationGenerator.prepare()
            case "notif_error":
                self.notificationGenerator.notificationOccurred(.error)
                self.notificationGenerator.prepare()
            case "notif_warning":
                self.notificationGenerator.notificationOccurred(.warning)
                self.notificationGenerator.prepare()
            case "heavy":
                self.heavyImpact.impactOccurred()
                self.heavyImpact.prepare()
            case "medium":
                self.mediumImpact.impactOccurred()
                self.mediumImpact.prepare()
            default:
                self.lightImpact.impactOccurred()
                self.lightImpact.prepare()
            }
        }
    }
}

// MARK: - Native Notifications & Background Completion Watcher

final class MiloNotificationManager: NSObject, UNUserNotificationCenterDelegate {
    static let shared = MiloNotificationManager()
    static let bgRefreshIdentifier = miloBgRefreshIdentifier()

    private let enabledKey = "milo_native_notif_enabled_v1"
    private let seenTaskIdsKey = "milo_native_seen_task_ids_v1"
    private let maxTrackedTaskIds = 250

    weak var rootController: MiloViewController?

    private var pendingTaskCount = 0
    private var activeSessionId: String?
    private var pendingTapSessionId: String?
    private var backgroundTaskId: UIBackgroundTaskIdentifier = .invalid
    private let stateLock = NSLock()

    func consumePendingTapSessionId() -> String? {
        stateLock.lock()
        defer { stateLock.unlock() }
        let sid = pendingTapSessionId
        pendingTapSessionId = nil
        return sid
    }

    var isEnabled: Bool {
        get { UserDefaults.standard.bool(forKey: enabledKey) }
        set { UserDefaults.standard.set(newValue, forKey: enabledKey) }
    }

    func configure() {
        UNUserNotificationCenter.current().delegate = self
        BGTaskScheduler.shared.register(forTaskWithIdentifier: Self.bgRefreshIdentifier, using: nil) { [weak self] task in
            guard let refreshTask = task as? BGAppRefreshTask else {
                task.setTaskCompleted(success: false)
                return
            }
            self?.handleBackgroundRefresh(refreshTask)
        }
    }

    /// Automatically prompts once on first connection if permission has never been requested yet.
    func requestPermissionIfNotDetermined() {
        UNUserNotificationCenter.current().getNotificationSettings { settings in
            guard settings.authorizationStatus == .notDetermined else { return }
            UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { granted, _ in
                if granted {
                    self.isEnabled = true
                }
            }
        }
    }

    func getStatus(completion: @escaping ([String: Any]) -> Void) {
        UNUserNotificationCenter.current().getNotificationSettings { settings in
            let perm: String
            switch settings.authorizationStatus {
            case .authorized, .provisional, .ephemeral:
                perm = "granted"
            case .denied:
                perm = "denied"
            default:
                perm = "prompt"
            }
            let effectiveEnabled = miloNotifEffectiveEnabled(self.isEnabled, perm)
            completion([
                "supported": true,
                "permission": perm,
                "enabled": effectiveEnabled,
                "mode": "native-local"
            ])
        }
    }

    func enable(completion: @escaping ([String: Any]) -> Void) {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { granted, _ in
            if granted {
                self.isEnabled = true
            }
            self.getStatus(completion: completion)
        }
    }

    func disable(completion: @escaping ([String: Any]) -> Void) {
        isEnabled = false
        BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: Self.bgRefreshIdentifier)
        endBackgroundGracePeriod()
        getStatus(completion: completion)
    }

    func syncTasks(pendingCount: Int, terminalIds: [String], activeSessionId: String?) {
        stateLock.lock()
        self.pendingTaskCount = max(0, pendingCount)
        self.activeSessionId = activeSessionId
        stateLock.unlock()

        if !terminalIds.isEmpty {
            markTasksSeen(terminalIds)
        }
        if pendingCount == 0 {
            endBackgroundGracePeriod()
        }
    }

    func notifyCompletion(
        taskId: String,
        sessionId: String?,
        status: String,
        title: String?,
        subtitle: String? = nil,
        body: String?,
        mediaPath: String? = nil,
        mediaKind: String? = nil
    ) {
        guard !taskId.isEmpty else { return }
        guard markTaskIfUnseen(taskId) else { return }

        let failed = (status == "failed")
        DispatchQueue.main.async {
            let appState = UIApplication.shared.applicationState
            self.stateLock.lock()
            let viewingSameSession = miloShouldUseForegroundHaptic(
                appState == .active,
                self.activeSessionId ?? "",
                sessionId ?? ""
            )
            self.stateLock.unlock()

            if viewingSameSession {
                MiloHapticsEngine.shared.trigger(failed ? "error" : "complete")
                return
            }

            guard self.isEnabled else { return }
            self.scheduleLocalNotification(
                taskId: taskId,
                sessionId: sessionId,
                failed: failed,
                title: title,
                subtitle: subtitle,
                body: body,
                mediaPath: mediaPath,
                mediaKind: mediaKind,
                incrementBadge: appState != .active
            )
        }
    }

    private func scheduleLocalNotification(
        taskId: String,
        sessionId: String?,
        failed: Bool,
        title: String?,
        subtitle: String? = nil,
        body: String?,
        mediaPath: String? = nil,
        mediaKind: String? = nil,
        incrementBadge: Bool,
        completion: (() -> Void)? = nil
    ) {
        let resolvedKind = (mediaKind ?? "").isEmpty
            ? miloNotifMediaKind(mediaPath ?? "")
            : (mediaKind ?? "")

        let dispatchNotification: (UNNotificationAttachment?) -> Void = { attachment in
            let content = UNMutableNotificationContent()
            content.title = miloDefaultNotifTitle(title ?? "")
            if let sub = subtitle, !sub.isEmpty {
                content.subtitle = sub
            }
            content.body = attachment != nil
                ? miloDefaultNotifBody(body ?? "", failed)
                : miloFormatNotifBody(body ?? "", failed, resolvedKind)
            content.sound = .default
            content.interruptionLevel = .timeSensitive
            content.threadIdentifier = miloNotifThreadId(sessionId ?? "")
            if let att = attachment {
                content.attachments = [att]
            }
            var info: [String: Any] = ["taskId": taskId, "status": failed ? "failed" : "completed"]
            if let sid = sessionId, !sid.isEmpty {
                info["sessionId"] = sid
            }
            content.userInfo = info
            if incrementBadge {
                let nextBadge = UIApplication.shared.applicationIconBadgeNumber + 1
                content.badge = NSNumber(value: max(1, nextBadge))
            }

            let request = UNNotificationRequest(
                identifier: miloNotifIdentifier(taskId),
                content: content,
                trigger: nil
            )
            UNUserNotificationCenter.current().add(request) { _ in
                completion?()
            }
        }

        if let mPath = mediaPath, !mPath.isEmpty, !resolvedKind.isEmpty {
            fetchNotificationAttachment(mediaPath: mPath, taskId: taskId) { attachment in
                DispatchQueue.main.async {
                    dispatchNotification(attachment)
                }
            }
        } else {
            dispatchNotification(nil)
        }
    }

    /// Downloads image, video, or audio over mTLS and prepares a UNNotificationAttachment.
    /// Converts .webp images to .png because UNNotificationAttachment only supports JPEG/PNG/GIF/MP4/MOV/MP3/M4A/WAV.
    private func fetchNotificationAttachment(
        mediaPath: String,
        taskId: String,
        completion: @escaping (UNNotificationAttachment?) -> Void
    ) {
        guard let baseURL = MiloMtlsStore.shared.serverURL,
              var comps = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) else {
            completion(nil)
            return
        }
        comps.path = "/api/files/content"
        comps.queryItems = [
            URLQueryItem(name: "path", value: mediaPath),
            URLQueryItem(name: "raw", value: "1")
        ]
        guard let mediaURL = comps.url else {
            completion(nil)
            return
        }

        let ext = miloNotifMediaExtension(mediaPath)
        guard !ext.isEmpty else {
            completion(nil)
            return
        }

        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 8
        config.timeoutIntervalForResource = 12
        let delegate = MiloMtlsURLSessionDelegate()
        let session = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)

        var req = URLRequest(url: mediaURL)
        req.httpMethod = "GET"
        req.cachePolicy = .reloadIgnoringLocalCacheData

        session.dataTask(with: req) { data, response, error in
            defer { session.finishTasksAndInvalidate() }
            guard error == nil,
                  let http = response as? HTTPURLResponse,
                  http.statusCode == 200,
                  let data = data,
                  !data.isEmpty,
                  data.count <= 15 * 1024 * 1024 else {
                completion(nil)
                return
            }

            var finalData = data
            var finalExt = ext
            if ext == "webp" || ext == "bmp" {
                if let img = UIImage(data: data), let pngData = img.pngData() {
                    finalData = pngData
                    finalExt = "png"
                } else {
                    completion(nil)
                    return
                }
            }

            let tempDir = FileManager.default.temporaryDirectory
            let safeTask = taskId.replacingOccurrences(of: "/", with: "_")
            let fileURL = tempDir.appendingPathComponent("milo-att-\(safeTask)-\(UUID().uuidString).\(finalExt)")
            do {
                try finalData.write(to: fileURL, options: .atomic)
                let attachment = try UNNotificationAttachment(identifier: "milo-media-\(safeTask)", url: fileURL, options: nil)
                completion(attachment)
            } catch {
                try? FileManager.default.removeItem(at: fileURL)
                completion(nil)
            }
        }.resume()
    }

    func handleDidEnterBackground() {
        stateLock.lock()
        let pending = pendingTaskCount
        stateLock.unlock()

        guard isEnabled, pending > 0 else { return }
        startBackgroundGracePeriod()
        scheduleBackgroundRefresh()
    }

    func handleDidBecomeActive() {
        endBackgroundGracePeriod()
        if #available(iOS 16.0, *) {
            UNUserNotificationCenter.current().setBadgeCount(0, withCompletionHandler: nil)
        } else {
            UIApplication.shared.applicationIconBadgeNumber = 0
        }
    }

    private func startBackgroundGracePeriod() {
        DispatchQueue.main.async {
            if self.backgroundTaskId != .invalid { return }
            self.backgroundTaskId = UIApplication.shared.beginBackgroundTask(withName: "milo-sse-completion") { [weak self] in
                self?.endBackgroundGracePeriod()
            }
        }
    }

    private func endBackgroundGracePeriod() {
        DispatchQueue.main.async {
            if self.backgroundTaskId != .invalid {
                let id = self.backgroundTaskId
                self.backgroundTaskId = .invalid
                UIApplication.shared.endBackgroundTask(id)
            }
        }
    }

    private func scheduleBackgroundRefresh() {
        let request = BGAppRefreshTaskRequest(identifier: Self.bgRefreshIdentifier)
        request.earliestBeginDate = Date(timeIntervalSinceNow: 45)
        try? BGTaskScheduler.shared.submit(request)
    }

    private func handleBackgroundRefresh(_ task: BGAppRefreshTask) {
        guard isEnabled, let baseURL = MiloMtlsStore.shared.serverURL else {
            task.setTaskCompleted(success: true)
            return
        }
        guard var comps = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) else {
            task.setTaskCompleted(success: false)
            return
        }
        comps.path = "/api/queue"
        comps.queryItems = [
            URLQueryItem(name: "limit", value: "30"),
            URLQueryItem(name: "includeRecentCompleted", value: "20")
        ]
        guard let queueURL = comps.url else {
            task.setTaskCompleted(success: false)
            return
        }

        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 15
        config.timeoutIntervalForResource = 20
        let delegate = MiloMtlsURLSessionDelegate()
        let session = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)

        var req = URLRequest(url: queueURL)
        req.httpMethod = "GET"
        req.cachePolicy = .reloadIgnoringLocalCacheData

        let dataTask = session.dataTask(with: req) { [weak self] data, response, error in
            defer { session.finishTasksAndInvalidate() }
            guard let self = self,
                  error == nil,
                  let http = response as? HTTPURLResponse,
                  http.statusCode == 200,
                  let data = data,
                  let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let tasks = json["tasks"] as? [[String: Any]] else {
                task.setTaskCompleted(success: false)
                return
            }

            var stillPending = 0
            let group = DispatchGroup()
            for item in tasks {
                guard let id = item["id"] as? String,
                      let status = item["status"] as? String else { continue }
                if miloIsPendingTaskStatus(status) {
                    stillPending += 1
                } else if miloIsTerminalTaskStatus(status) {
                    if self.markTaskIfUnseen(id) {
                        let sid = item["sessionId"] as? String
                        let preview = item["notificationPreview"] as? [String: Any]
                        let title = (preview?["title"] as? String) ?? (item["prompt"] as? String)
                        let subtitle = preview?["subtitle"] as? String
                        let body = (preview?["body"] as? String) ?? (item["error"] as? String)
                        let mediaPath = preview?["mediaPath"] as? String
                        let mediaKind = preview?["mediaKind"] as? String
                        group.enter()
                        DispatchQueue.main.async {
                            self.scheduleLocalNotification(
                                taskId: id,
                                sessionId: sid,
                                failed: status == "failed",
                                title: title,
                                subtitle: subtitle,
                                body: body,
                                mediaPath: mediaPath,
                                mediaKind: mediaKind,
                                incrementBadge: true
                            ) {
                                group.leave()
                            }
                        }
                    }
                }
            }

            if stillPending > 0 {
                self.scheduleBackgroundRefresh()
            }
            group.notify(queue: .global(qos: .utility)) {
                task.setTaskCompleted(success: true)
            }
        }

        task.expirationHandler = {
            dataTask.cancel()
            session.invalidateAndCancel()
        }
        dataTask.resume()
    }

    private func markTaskIfUnseen(_ taskId: String) -> Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        let seen = UserDefaults.standard.stringArray(forKey: seenTaskIdsKey) ?? []
        let tracker = MiloSeenTaskTracker(maxTrackedTaskIds, seen)
        guard tracker.recordIfUnseen(taskId) else {
            return false
        }
        UserDefaults.standard.set(tracker.items, forKey: seenTaskIdsKey)
        return true
    }

    private func markTasksSeen(_ taskIds: [String]) {
        stateLock.lock()
        defer { stateLock.unlock() }
        let seen = UserDefaults.standard.stringArray(forKey: seenTaskIdsKey) ?? []
        let tracker = MiloSeenTaskTracker(maxTrackedTaskIds, seen)
        guard tracker.recordBatch(taskIds) else { return }
        UserDefaults.standard.set(tracker.items, forKey: seenTaskIdsKey)
    }

    // MARK: UNUserNotificationCenterDelegate

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .sound, .list])
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let userInfo = response.notification.request.content.userInfo
        if let sessionId = userInfo["sessionId"] as? String, !sessionId.isEmpty {
            DispatchQueue.main.async {
                if let root = self.rootController {
                    root.openSession(sessionId)
                } else {
                    self.stateLock.lock()
                    self.pendingTapSessionId = sessionId
                    self.stateLock.unlock()
                }
            }
        }
        completionHandler()
    }
}

// MARK: - Encrypted One-Time QR Code Pairing (AES-256-GCM)

final class MiloQrPairingService {
    static let shared = MiloQrPairingService()

    struct PairingRequest {
        let endpoint: URL
        let keyData: Data
    }

    func parsePairingURL(_ url: URL) -> PairingRequest? {
        guard miloIsPairingURLParts(url.scheme ?? "", url.host ?? ""),
              let comps = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let items = comps.queryItems else {
            return nil
        }
        guard let uStr = items.first(where: { $0.name == "u" })?.value,
              let kStr = items.first(where: { $0.name == "k" })?.value,
              let endpoint = URL(string: uStr),
              miloIsValidHttpScheme(endpoint.scheme ?? ""),
              let keyData = Self.decodeBase64URL(kStr),
              keyData.count == 32 else {
            return nil
        }
        return PairingRequest(endpoint: endpoint, keyData: keyData)
    }

    func pair(from url: URL, completion: @escaping (Result<URL, Error>) -> Void) {
        guard let req = parsePairingURL(url) else {
            completion(.failure(NSError(domain: "MiloQrPair", code: 1, userInfo: [NSLocalizedDescriptionKey: "Invalid Milo QR code."])))
            return
        }

        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 12
        config.timeoutIntervalForResource = 15
        let session = URLSession(configuration: config)

        var httpReq = URLRequest(url: req.endpoint)
        httpReq.httpMethod = "GET"
        httpReq.cachePolicy = .reloadIgnoringLocalCacheData

        session.dataTask(with: httpReq) { data, response, error in
            defer { session.finishTasksAndInvalidate() }
            if let error = error {
                completion(.failure(NSError(domain: "MiloQrPair", code: 2, userInfo: [NSLocalizedDescriptionKey: "Could not reach your computer. Check that both devices share the same Wi-Fi network. (\(error.localizedDescription))"])))
                return
            }
            guard let http = response as? HTTPURLResponse else {
                completion(.failure(NSError(domain: "MiloQrPair", code: 3, userInfo: [NSLocalizedDescriptionKey: "Could not read response from your computer."])))
                return
            }
            if http.statusCode == 410 {
                completion(.failure(NSError(domain: "MiloQrPair", code: 4, userInfo: [NSLocalizedDescriptionKey: miloPairingHttpError(http.statusCode)])))
                return
            }
            guard http.statusCode == 200, let blob = data, blob.count > 28 else {
                completion(.failure(NSError(domain: "MiloQrPair", code: 5, userInfo: [NSLocalizedDescriptionKey: miloPairingHttpError(http.statusCode)])))
                return
            }
            do {
                let key = SymmetricKey(data: req.keyData)
                let sealedBox = try AES.GCM.SealedBox(combined: blob)
                let plaintext = try AES.GCM.open(sealedBox, using: key)
                let targetURL = try MiloMtlsStore.shared.importMobileConfigData(plaintext)
                completion(.success(targetURL))
            } catch {
                completion(.failure(NSError(domain: "MiloQrPair", code: 6, userInfo: [NSLocalizedDescriptionKey: "Failed to decrypt or verify profile: \(error.localizedDescription)"])))
            }
        }.resume()
    }

    private static func decodeBase64URL(_ input: String) -> Data? {
        var b64 = input
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        let pad = miloBase64PaddingNeeded(b64.count)
        if pad > 0 {
            b64.append(String(repeating: "=", count: pad))
        }
        return Data(base64Encoded: b64)
    }
}

// MARK: - Native Camera QR Code Scanner

final class MiloQrScannerViewController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    var onCodeScanned: ((URL) -> Void)?

    private let captureSession = AVCaptureSession()
    private var previewLayer: AVCaptureVideoPreviewLayer?
    private var didFinishScan = false

    override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        setupOverlayUI()
        checkCameraAndStart()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        previewLayer?.frame = view.bounds
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        stopSession()
    }

    private func checkCameraAndStart() {
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized:
            configureCaptureSession()
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .video) { [weak self] granted in
                DispatchQueue.main.async {
                    if granted {
                        self?.configureCaptureSession()
                    } else {
                        self?.showCameraError("Camera access was denied. Enable Camera for Milo in iOS Settings.")
                    }
                }
            }
        default:
            showCameraError("Camera access is required. Enable Camera for Milo in iOS Settings.")
        }
    }

    private func configureCaptureSession() {
        guard let device = AVCaptureDevice.default(for: .video),
              let input = try? AVCaptureDeviceInput(device: device),
              captureSession.canAddInput(input) else {
            showCameraError("Could not start the camera on this device.")
            return
        }
        captureSession.addInput(input)

        let metadataOutput = AVCaptureMetadataOutput()
        guard captureSession.canAddOutput(metadataOutput) else {
            showCameraError("Could not initialize the QR scanner.")
            return
        }
        captureSession.addOutput(metadataOutput)
        metadataOutput.setMetadataObjectsDelegate(self, queue: DispatchQueue.main)
        metadataOutput.metadataObjectTypes = [.qr]

        let preview = AVCaptureVideoPreviewLayer(session: captureSession)
        preview.frame = view.bounds
        preview.videoGravity = .resizeAspectFill
        view.layer.insertSublayer(preview, at: 0)
        self.previewLayer = preview

        DispatchQueue.global(qos: .userInitiated).async {
            self.captureSession.startRunning()
        }
    }

    private func stopSession() {
        if captureSession.isRunning {
            DispatchQueue.global(qos: .userInitiated).async {
                self.captureSession.stopRunning()
            }
        }
    }

    private func setupOverlayUI() {
        let reticle = UIView()
        reticle.translatesAutoresizingMaskIntoConstraints = false
        reticle.layer.cornerRadius = 24
        reticle.layer.borderWidth = 2.5
        reticle.layer.borderColor = UIColor(red: 57.0/255.0, green: 211.0/255.0, blue: 159.0/255.0, alpha: 0.95).cgColor
        reticle.backgroundColor = .clear
        view.addSubview(reticle)

        let hintPill = UIView()
        hintPill.translatesAutoresizingMaskIntoConstraints = false
        hintPill.backgroundColor = UIColor(white: 0.08, alpha: 0.82)
        hintPill.layer.cornerRadius = 16
        hintPill.layer.borderWidth = 1
        hintPill.layer.borderColor = UIColor(white: 1.0, alpha: 0.14).cgColor

        let hintLabel = UILabel()
        hintLabel.translatesAutoresizingMaskIntoConstraints = false
        hintLabel.text = "Point the camera at the Milo QR code on your computer"
        hintLabel.font = UIFont.systemFont(ofSize: 14, weight: .semibold)
        hintLabel.textColor = .white
        hintLabel.textAlignment = .center
        hintLabel.numberOfLines = 0
        hintPill.addSubview(hintLabel)
        view.addSubview(hintPill)

        let closeBtn = UIButton(type: .system)
        closeBtn.translatesAutoresizingMaskIntoConstraints = false
        closeBtn.setTitle("Close", for: .normal)
        closeBtn.titleLabel?.font = UIFont.systemFont(ofSize: 16, weight: .semibold)
        closeBtn.setTitleColor(.white, for: .normal)
        closeBtn.backgroundColor = UIColor(white: 0.12, alpha: 0.85)
        closeBtn.layer.cornerRadius = 14
        closeBtn.addTarget(self, action: #selector(closeTapped), for: .touchUpInside)
        view.addSubview(closeBtn)

        NSLayoutConstraint.activate([
            reticle.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            reticle.centerYAnchor.constraint(equalTo: view.centerYAnchor, constant: -24),
            reticle.widthAnchor.constraint(equalToConstant: 248),
            reticle.heightAnchor.constraint(equalToConstant: 248),

            hintLabel.leadingAnchor.constraint(equalTo: hintPill.leadingAnchor, constant: 16),
            hintLabel.trailingAnchor.constraint(equalTo: hintPill.trailingAnchor, constant: -16),
            hintLabel.topAnchor.constraint(equalTo: hintPill.topAnchor, constant: 12),
            hintLabel.bottomAnchor.constraint(equalTo: hintPill.bottomAnchor, constant: -12),

            hintPill.topAnchor.constraint(equalTo: reticle.bottomAnchor, constant: 24),
            hintPill.leadingAnchor.constraint(greaterThanOrEqualTo: view.safeAreaLayoutGuide.leadingAnchor, constant: 24),
            hintPill.trailingAnchor.constraint(lessThanOrEqualTo: view.safeAreaLayoutGuide.trailingAnchor, constant: -24),
            hintPill.centerXAnchor.constraint(equalTo: view.centerXAnchor),

            closeBtn.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -20),
            closeBtn.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            closeBtn.widthAnchor.constraint(equalToConstant: 140),
            closeBtn.heightAnchor.constraint(equalToConstant: 46)
        ])
    }

    private func showCameraError(_ message: String) {
        let alert = UIAlertController(title: "QR Scan Unavailable", message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in
            self.dismiss(animated: true)
        })
        present(alert, animated: true)
    }

    @objc private func closeTapped() {
        dismiss(animated: true)
    }

    func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput metadataObjects: [AVMetadataObject], from connection: AVCaptureConnection) {
        guard !didFinishScan,
              let obj = metadataObjects.first as? AVMetadataMachineReadableCodeObject,
              let value = obj.stringValue,
              let url = URL(string: value),
              MiloQrPairingService.shared.parsePairingURL(url) != nil else {
            return
        }
        didFinishScan = true
        stopSession()
        MiloHapticsEngine.shared.trigger("complete")
        dismiss(animated: true) {
            self.onCodeScanned?(url)
        }
    }
}

// MARK: - Root Pure-Swift WKWebView Controller

@objc(MiloViewController)
final class MiloViewController: UIViewController, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler, UIDocumentPickerDelegate {

    private var webView: WKWebView!
    private var splashCover: UIView?
    private var setupOverlay: UIView?
    private var statusLabel: UILabel?
    private var retryButton: UIButton?
    private var isDarkTheme = true
    private var hasFinishedInitialLoad = false
    private var pendingDeepLinkSessionId: String?

    private static let darkBgColor = UIColor(red: 12.0/255.0, green: 13.0/255.0, blue: 16.0/255.0, alpha: 1.0)
    private static let launchBgColor = UIColor(red: 23.0/255.0, green: 26.0/255.0, blue: 31.0/255.0, alpha: 1.0)
    private static let lightBgColor = UIColor.white

    override var preferredStatusBarStyle: UIStatusBarStyle {
        return isDarkTheme ? .lightContent : .darkContent
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        MiloNotificationManager.shared.rootController = self
        if let pending = MiloNotificationManager.shared.consumePendingTapSessionId() {
            pendingDeepLinkSessionId = pending
        }
        view.backgroundColor = Self.launchBgColor

        setupWebView()
        setupSplashCover()
        connectIfConfigured()
    }

    private func setupWebView() {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.suppressesIncrementalRendering = false
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        config.applicationNameForUserAgent = "MiloNativeiOS/1.0"

        let controller = WKUserContentController()
        let bridgeScript = WKUserScript(
            source: Self.nativeBridgeJS,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        controller.addUserScript(bridgeScript)
        controller.add(self, name: "miloNative")
        config.userContentController = controller

        let wv = WKWebView(frame: .zero, configuration: config)
        wv.translatesAutoresizingMaskIntoConstraints = false
        wv.navigationDelegate = self
        wv.uiDelegate = self
        wv.allowsLinkPreview = false
        wv.allowsBackForwardNavigationGestures = false
        wv.isOpaque = true
        wv.backgroundColor = Self.darkBgColor
        wv.scrollView.backgroundColor = Self.darkBgColor
        wv.scrollView.contentInsetAdjustmentBehavior = .never
        wv.scrollView.bounces = true

        view.addSubview(wv)
        NSLayoutConstraint.activate([
            wv.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            wv.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            wv.topAnchor.constraint(equalTo: view.topAnchor),
            wv.bottomAnchor.constraint(equalTo: view.bottomAnchor)
        ])
        self.webView = wv
    }

    private func setupSplashCover() {
        let cover = UIView()
        cover.translatesAutoresizingMaskIntoConstraints = false
        cover.backgroundColor = Self.launchBgColor

        let iconView = UIImageView(image: UIImage(named: "Splash"))
        iconView.translatesAutoresizingMaskIntoConstraints = false
        iconView.contentMode = .scaleAspectFit

        cover.addSubview(iconView)
        view.addSubview(cover)
        NSLayoutConstraint.activate([
            cover.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            cover.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            cover.topAnchor.constraint(equalTo: view.topAnchor),
            cover.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            iconView.centerXAnchor.constraint(equalTo: cover.centerXAnchor),
            iconView.centerYAnchor.constraint(equalTo: cover.centerYAnchor),
            iconView.widthAnchor.constraint(equalToConstant: 128),
            iconView.heightAnchor.constraint(equalToConstant: 128)
        ])
        self.splashCover = cover
    }

    private func dismissSplashCover() {
        guard let cover = splashCover else { return }
        splashCover = nil
        UIView.animate(withDuration: 0.16, animations: {
            cover.alpha = 0
        }, completion: { _ in
            cover.removeFromSuperview()
        })
    }

    func connectIfConfigured() {
        _ = MiloMtlsStore.shared.importBundledProfileIfNeeded()
        if let target = MiloMtlsStore.shared.launchURL {
            hideSetupOverlay()
            var req = URLRequest(url: target)
            req.cachePolicy = .reloadIgnoringLocalCacheData
            webView.load(req)
        } else {
            dismissSplashCover()
            showSetupOverlay(statusMessage: nil)
        }
    }

    func handleIncomingProfileURL(_ url: URL) {
        loadViewIfNeeded()
        do {
            let target = try MiloMtlsStore.shared.importMobileConfig(from: url)
            hideSetupOverlay()
            var req = URLRequest(url: target)
            req.cachePolicy = .reloadIgnoringLocalCacheData
            webView.load(req)
        } catch {
            dismissSplashCover()
            showSetupOverlay(statusMessage: error.localizedDescription)
        }
    }

    func handleIncomingPairingURL(_ url: URL) {
        loadViewIfNeeded()
        dismissSplashCover()
        showSetupOverlay(statusMessage: "Fetching encrypted Milo profile from your computer...")
        MiloQrPairingService.shared.pair(from: url) { [weak self] result in
            DispatchQueue.main.async {
                guard let self = self else { return }
                switch result {
                case .success(let target):
                    MiloHapticsEngine.shared.trigger("complete")
                    self.hideSetupOverlay()
                    var req = URLRequest(url: target)
                    req.cachePolicy = .reloadIgnoringLocalCacheData
                    self.webView.load(req)
                case .failure(let error):
                    MiloHapticsEngine.shared.trigger("error")
                    self.showSetupOverlay(statusMessage: error.localizedDescription)
                }
            }
        }
    }

    func openSession(_ sessionId: String) {
        let valid = sessionId.range(of: "^ses_[a-zA-Z0-9_-]+$", options: .regularExpression) != nil
        guard valid else { return }
        if !hasFinishedInitialLoad {
            pendingDeepLinkSessionId = sessionId
            return
        }
        let js = "window.__miloPendingOpenSessionId = '\(sessionId)'; window.dispatchEvent(new CustomEvent('milo-open', { detail: { sessionId: '\(sessionId)' } }));"
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    private func applyTheme(_ theme: String) {
        let dark = (theme != "light")
        isDarkTheme = dark
        let bg = dark ? Self.darkBgColor : Self.lightBgColor
        view.backgroundColor = bg
        webView.backgroundColor = bg
        webView.scrollView.backgroundColor = bg
        setNeedsStatusBarAppearanceUpdate()
    }

    // MARK: WKScriptMessageHandler

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "miloNative" else { return }
        // Restrict native bridge calls strictly to the configured Milo server host.
        if let serverHost = MiloMtlsStore.shared.serverURL?.host,
           message.frameInfo.securityOrigin.host != serverHost {
            return
        }
        guard let body = message.body as? [String: Any],
              let action = body["action"] as? String else { return }

        let callbackId = body["callbackId"] as? String

        switch action {
        case "haptic":
            let kind = (body["kind"] as? String) ?? "light"
            MiloHapticsEngine.shared.trigger(kind)
        case "selectionStart":
            MiloHapticsEngine.shared.beginSelection()
        case "selectionChanged":
            MiloHapticsEngine.shared.selectionChanged()
        case "selectionEnd":
            MiloHapticsEngine.shared.endSelection()
        case "setTheme":
            if let theme = body["theme"] as? String {
                applyTheme(theme)
            }
        case "syncTasks":
            let pendingCount = (body["pendingCount"] as? Int) ?? 0
            let terminalIds = (body["terminalIds"] as? [String]) ?? []
            let activeSessionId = body["activeSessionId"] as? String
            MiloNotificationManager.shared.syncTasks(
                pendingCount: pendingCount,
                terminalIds: terminalIds,
                activeSessionId: activeSessionId
            )
        case "notifStatus":
            MiloNotificationManager.shared.getStatus { [weak self] status in
                self?.resolveCallback(callbackId, ok: true, value: status)
            }
        case "notifEnable":
            MiloNotificationManager.shared.enable { [weak self] status in
                self?.resolveCallback(callbackId, ok: true, value: status)
            }
        case "notifDisable":
            MiloNotificationManager.shared.disable { [weak self] status in
                self?.resolveCallback(callbackId, ok: true, value: status)
            }
        case "notifTrigger":
            let taskId = (body["taskId"] as? String) ?? ""
            let sessionId = body["sessionId"] as? String
            let status = (body["status"] as? String) ?? "completed"
            let title = body["title"] as? String
            let subtitle = body["subtitle"] as? String
            let text = body["body"] as? String
            let mediaPath = body["mediaPath"] as? String
            let mediaKind = body["mediaKind"] as? String
            MiloNotificationManager.shared.notifyCompletion(
                taskId: taskId,
                sessionId: sessionId,
                status: status,
                title: title,
                subtitle: subtitle,
                body: text,
                mediaPath: mediaPath,
                mediaKind: mediaKind
            )
        case "openProfileImporter":
            openProfilePicker()
        case "reloadFresh":
            webView.reloadFromOrigin()
        default:
            break
        }
    }

    private func resolveCallback(_ callbackId: String?, ok: Bool, value: Any) {
        guard let id = callbackId, !id.isEmpty else { return }
        guard let data = try? JSONSerialization.data(withJSONObject: value, options: []),
              let json = String(data: data, encoding: .utf8) else { return }
        let safeId = id.replacingOccurrences(of: "'", with: "")
        DispatchQueue.main.async {
            self.webView.evaluateJavaScript("window.__miloNativeResolve('\(safeId)', \(ok ? "true" : "false"), \(json));", completionHandler: nil)
        }
    }

    // MARK: WKNavigationDelegate

    func webView(
        _ webView: WKWebView,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        MiloMtlsStore.shared.handleAuthChallenge(challenge, completionHandler: completionHandler)
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let navURL = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }
        if let serverURL = MiloMtlsStore.shared.serverURL,
           navURL.host == serverURL.host,
           navURL.port == serverURL.port {
            decisionHandler(.allow)
            return
        }
        if navigationAction.navigationType == .linkActivated,
           let scheme = navURL.scheme?.lowercased(),
           scheme == "http" || scheme == "https" || scheme == "mailto" {
            UIApplication.shared.open(navURL, options: [:], completionHandler: nil)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        hasFinishedInitialLoad = true
        hideSetupOverlay()
        dismissSplashCover()
        if MiloMtlsStore.shared.isConfigured {
            MiloNotificationManager.shared.requestPermissionIfNotDetermined()
        }
        if let pendingSid = pendingDeepLinkSessionId {
            pendingDeepLinkSessionId = nil
            openSession(pendingSid)
        }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let nsErr = error as NSError
        if nsErr.code != NSURLErrorCancelled {
            dismissSplashCover()
            showSetupOverlay(statusMessage: "Connection failed: \(error.localizedDescription)")
        }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        connectIfConfigured()
    }

    // MARK: WKUIDelegate

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url {
            UIApplication.shared.open(url, options: [:], completionHandler: nil)
        }
        return nil
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        let alert = UIAlertController(title: "Milo", message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
        present(alert, animated: true)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        let alert = UIAlertController(title: "Milo", message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(false) })
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(true) })
        present(alert, animated: true)
    }

    // MARK: Onboarding & Error Overlay

    func showSetupOverlay(statusMessage: String?) {
        DispatchQueue.main.async {
            if self.setupOverlay == nil {
                self.buildSetupOverlay()
            }
            self.statusLabel?.text = statusMessage ?? "Scan the QR code on your computer to import your certificate and configure alerts."
            self.retryButton?.isHidden = !MiloMtlsStore.shared.isConfigured
            self.setupOverlay?.isHidden = false
            if let overlay = self.setupOverlay {
                self.view.bringSubviewToFront(overlay)
            }
        }
    }

    func hideSetupOverlay() {
        DispatchQueue.main.async {
            self.setupOverlay?.isHidden = true
        }
    }

    private func buildSetupOverlay() {
        let overlay = UIView()
        overlay.translatesAutoresizingMaskIntoConstraints = false
        overlay.backgroundColor = Self.launchBgColor

        let stack = UIStackView()
        stack.axis = .vertical
        stack.alignment = .fill
        stack.spacing = 16
        stack.translatesAutoresizingMaskIntoConstraints = false

        let iconWrap = UIView()
        iconWrap.translatesAutoresizingMaskIntoConstraints = false
        let iconImg = UIImageView(image: UIImage(named: "Splash"))
        iconImg.translatesAutoresizingMaskIntoConstraints = false
        iconImg.contentMode = .scaleAspectFit
        iconImg.layer.cornerRadius = 20
        iconImg.clipsToBounds = true
        iconWrap.addSubview(iconImg)
        NSLayoutConstraint.activate([
            iconImg.leadingAnchor.constraint(equalTo: iconWrap.leadingAnchor),
            iconImg.topAnchor.constraint(equalTo: iconWrap.topAnchor),
            iconImg.bottomAnchor.constraint(equalTo: iconWrap.bottomAnchor),
            iconImg.widthAnchor.constraint(equalToConstant: 72),
            iconImg.heightAnchor.constraint(equalToConstant: 72)
        ])

        let title = UILabel()
        title.text = "Milo"
        title.font = UIFont.systemFont(ofSize: 28, weight: .bold)
        title.textColor = .white

        let desc = UILabel()
        desc.font = UIFont.systemFont(ofSize: 15, weight: .regular)
        desc.textColor = UIColor(white: 0.72, alpha: 1.0)
        desc.numberOfLines = 0
        self.statusLabel = desc

        let guideCard = UIView()
        guideCard.translatesAutoresizingMaskIntoConstraints = false
        guideCard.backgroundColor = UIColor(white: 1.0, alpha: 0.06)
        guideCard.layer.cornerRadius = 16
        guideCard.layer.borderWidth = 1
        guideCard.layer.borderColor = UIColor(white: 1.0, alpha: 0.1).cgColor

        let guideStack = UIStackView()
        guideStack.axis = .vertical
        guideStack.spacing = 10
        guideStack.translatesAutoresizingMaskIntoConstraints = false

        let step1 = UILabel()
        step1.text = "1. Run npm run pair:iphone on your computer"
        step1.font = UIFont.systemFont(ofSize: 13.5, weight: .medium)
        step1.textColor = UIColor(white: 0.90, alpha: 1.0)
        step1.numberOfLines = 0

        let step2 = UILabel()
        step2.text = "2. Scan the QR code below and allow notifications"
        step2.font = UIFont.systemFont(ofSize: 13.5, weight: .medium)
        step2.textColor = UIColor(white: 0.90, alpha: 1.0)
        step2.numberOfLines = 0

        guideStack.addArrangedSubview(step1)
        guideStack.addArrangedSubview(step2)
        guideCard.addSubview(guideStack)
        NSLayoutConstraint.activate([
            guideStack.leadingAnchor.constraint(equalTo: guideCard.leadingAnchor, constant: 16),
            guideStack.trailingAnchor.constraint(equalTo: guideCard.trailingAnchor, constant: -16),
            guideStack.topAnchor.constraint(equalTo: guideCard.topAnchor, constant: 14),
            guideStack.bottomAnchor.constraint(equalTo: guideCard.bottomAnchor, constant: -14)
        ])

        let qrBtn = UIButton(type: .system)
        qrBtn.setTitle("Pair via QR Code", for: .normal)
        qrBtn.titleLabel?.font = UIFont.systemFont(ofSize: 16, weight: .bold)
        qrBtn.backgroundColor = .white
        qrBtn.setTitleColor(.black, for: .normal)
        qrBtn.layer.cornerRadius = 14
        qrBtn.heightAnchor.constraint(equalToConstant: 52).isActive = true
        qrBtn.addTarget(self, action: #selector(openQrScanner), for: .touchUpInside)

        let importBtn = UIButton(type: .system)
        importBtn.setTitle("Import Profile (.mobileconfig)", for: .normal)
        importBtn.titleLabel?.font = UIFont.systemFont(ofSize: 14.5, weight: .semibold)
        importBtn.backgroundColor = UIColor(white: 1.0, alpha: 0.10)
        importBtn.setTitleColor(.white, for: .normal)
        importBtn.layer.cornerRadius = 14
        importBtn.heightAnchor.constraint(equalToConstant: 46).isActive = true
        importBtn.addTarget(self, action: #selector(openProfilePicker), for: .touchUpInside)

        let retryBtn = UIButton(type: .system)
        retryBtn.setTitle("Retry Connection", for: .normal)
        retryBtn.titleLabel?.font = UIFont.systemFont(ofSize: 14.5, weight: .medium)
        retryBtn.backgroundColor = UIColor(white: 1.0, alpha: 0.08)
        retryBtn.setTitleColor(UIColor(white: 0.82, alpha: 1.0), for: .normal)
        retryBtn.layer.cornerRadius = 14
        retryBtn.heightAnchor.constraint(equalToConstant: 44).isActive = true
        retryBtn.addTarget(self, action: #selector(retryConnection), for: .touchUpInside)
        self.retryButton = retryBtn

        stack.addArrangedSubview(iconWrap)
        stack.addArrangedSubview(title)
        stack.addArrangedSubview(desc)
        stack.addArrangedSubview(guideCard)
        stack.addArrangedSubview(qrBtn)
        stack.addArrangedSubview(importBtn)
        stack.addArrangedSubview(retryBtn)

        overlay.addSubview(stack)
        view.addSubview(overlay)

        NSLayoutConstraint.activate([
            overlay.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            overlay.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            overlay.topAnchor.constraint(equalTo: view.topAnchor),
            overlay.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            stack.leadingAnchor.constraint(equalTo: overlay.safeAreaLayoutGuide.leadingAnchor, constant: 24),
            stack.trailingAnchor.constraint(equalTo: overlay.safeAreaLayoutGuide.trailingAnchor, constant: -24),
            stack.centerYAnchor.constraint(equalTo: overlay.centerYAnchor)
        ])

        self.setupOverlay = overlay
    }

    @objc private func openQrScanner() {
        let scanner = MiloQrScannerViewController()
        scanner.modalPresentationStyle = .fullScreen
        scanner.onCodeScanned = { [weak self] url in
            self?.handleIncomingPairingURL(url)
        }
        present(scanner, animated: true)
    }

    @objc private func openProfilePicker() {
        let types: [UTType] = [
            UTType(filenameExtension: "mobileconfig") ?? .data,
            .xml,
            .propertyList,
            .data
        ]
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: types, asCopy: true)
        picker.delegate = self
        picker.allowsMultipleSelection = false
        present(picker, animated: true)
    }

    @objc private func retryConnection() {
        connectIfConfigured()
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        guard let url = urls.first else { return }
        handleIncomingProfileURL(url)
    }

    // MARK: Injected JavaScript Bridge

    private static let nativeBridgeJS = """
    (function() {
      if (window.MiloNative) return;
      var callbacks = new Map();
      var nextId = 1;
      function post(action, payload) {
        try {
          window.webkit.messageHandlers.miloNative.postMessage(Object.assign({ action: action }, payload || {}));
        } catch (_) {}
      }
      function call(action, payload) {
        return new Promise(function(resolve, reject) {
          var id = String(nextId++);
          callbacks.set(id, { resolve: resolve, reject: reject });
          try {
            window.webkit.messageHandlers.miloNative.postMessage(Object.assign({ action: action, callbackId: id }, payload || {}));
          } catch (err) {
            callbacks.delete(id);
            reject(err);
          }
        });
      }
      window.__miloNativeResolve = function(id, ok, value) {
        var entry = callbacks.get(String(id));
        if (!entry) return;
        callbacks.delete(String(id));
        if (ok) entry.resolve(value);
        else entry.reject(new Error(typeof value === 'string' ? value : 'Native call failed'));
      };
      window.MiloNative = Object.freeze({
        isNative: true,
        platform: 'ios',
        version: '1.0.0',
        haptic: function(kind) { post('haptic', { kind: kind }); },
        selectionStart: function() { post('selectionStart'); },
        selectionChanged: function() { post('selectionChanged'); },
        selectionEnd: function() { post('selectionEnd'); },
        setTheme: function(theme) { post('setTheme', { theme: theme }); },
        syncTasks: function(state) { post('syncTasks', state || {}); },
        openProfileImporter: function() { post('openProfileImporter'); },
        reloadFresh: function() { post('reloadFresh'); },
        notifications: Object.freeze({
          getStatus: function() { return call('notifStatus'); },
          enable: function() { return call('notifEnable'); },
          disable: function() { return call('notifDisable'); },
          notify: function(payload) { post('notifTrigger', payload || {}); }
        })
      });
    })();
    """
}

// MARK: - AppDelegate

@main
class AppDelegate: UIResponder, UIApplicationDelegate {

    var window: UIWindow?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        // Generous URLCache for Vite immutable JS/CSS/font bundles on disk
        URLCache.shared = URLCache(
            memoryCapacity: miloUrlCacheMemoryBytes(),
            diskCapacity: miloUrlCacheDiskBytes(),
            directory: nil
        )
        MiloMtlsStore.shared.prewarm()
        MiloHapticsEngine.shared.prepareAll()
        MiloNotificationManager.shared.configure()
        return true
    }

    func applicationDidEnterBackground(_ application: UIApplication) {
        MiloNotificationManager.shared.handleDidEnterBackground()
    }

    func applicationDidBecomeActive(_ application: UIApplication) {
        MiloNotificationManager.shared.handleDidBecomeActive()
        MiloHapticsEngine.shared.prepareAll()
    }

    func application(_ app: UIApplication, open url: URL, options: [UIApplication.OpenURLOptionsKey: Any] = [:]) -> Bool {
        let kind = miloClassifyIncomingURL(url.scheme ?? "", url.host ?? "", url.isFileURL, url.pathExtension)
        if kind == "pair" {
            if let root = window?.rootViewController as? MiloViewController {
                root.handleIncomingPairingURL(url)
                return true
            }
        }
        if kind == "mobileconfig" {
            if let root = window?.rootViewController as? MiloViewController {
                root.handleIncomingProfileURL(url)
                return true
            }
        }
        return false
    }
}
