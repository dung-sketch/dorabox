const LEGAL_SHARED_STYLES: &str = r#"
  :root {
    --primary: #0066FF;
    --primary-soft: rgba(0, 102, 255, 0.10);
    --bg-page: #F4F7FB;
    --bg-surface: #FFFFFF;
    --text-main: #0F172A;
    --text-sub: #475569;
    --text-muted: #64748B;
    --border: #E2E8F0;
    --green: #10B981;
    --purple: #7C3AED;
  }
  * { margin: 0; padding: 0; box-sizing: border-box; font-family: 'Plus Jakarta Sans', -apple-system, sans-serif; }
  h1, h2, h3 { font-family: 'Quicksand', sans-serif; }
  body {
    background: radial-gradient(circle at top right, rgba(0, 102, 255, 0.06), transparent 42%), var(--bg-page);
    color: var(--text-main);
    line-height: 1.7;
    padding: 32px 16px 72px;
    display: flex;
    justify-content: center;
  }
  .page-wrap { max-width: 820px; width: 100%; }
  .hero {
    background: linear-gradient(135deg, #EFF6FF 0%, #FFFFFF 55%, #F5F3FF 100%);
    border: 1px solid rgba(0, 102, 255, 0.18);
    border-radius: 26px;
    padding: 36px 32px;
    margin-bottom: 20px;
    box-shadow: 0 12px 32px rgba(15, 23, 42, 0.04);
  }
  .hero-top { display: flex; align-items: center; gap: 16px; margin-bottom: 16px; flex-wrap: wrap; }
  .logo-img { width: 54px; height: 54px; border-radius: 16px; box-shadow: 0 6px 16px rgba(0, 102, 255, 0.22); }
  .badge-v5 {
    display: inline-block;
    background: var(--primary-soft);
    color: var(--primary);
    font-size: 11px;
    font-weight: 800;
    letter-spacing: 0.5px;
    padding: 4px 10px;
    border-radius: 999px;
    margin-bottom: 6px;
  }
  h1 { font-size: 26px; font-weight: 800; color: var(--text-main); letter-spacing: -0.4px; }
  .date { font-size: 13px; color: var(--text-muted); margin-top: 2px; }
  .pills { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 14px; }
  .pill {
    font-size: 12px;
    font-weight: 700;
    padding: 6px 12px;
    border-radius: 999px;
    background: #FFFFFF;
    border: 1px solid var(--border);
    color: var(--text-main);
  }
  .pill.green { color: var(--green); border-color: rgba(16, 185, 129, 0.28); background: rgba(16, 185, 129, 0.07); }
  .pill.blue { color: var(--primary); border-color: rgba(0, 102, 255, 0.28); background: rgba(0, 102, 255, 0.07); }
  .pill.purple { color: var(--purple); border-color: rgba(124, 58, 237, 0.28); background: rgba(124, 58, 237, 0.07); }
  .card {
    background: var(--bg-surface);
    border: 1px solid var(--border);
    border-radius: 22px;
    padding: 26px 28px;
    margin-bottom: 16px;
    box-shadow: 0 4px 18px rgba(15, 23, 42, 0.025);
  }
  h2 { font-size: 18px; font-weight: 800; color: var(--primary); margin-bottom: 12px; }
  p, li { font-size: 14.5px; color: var(--text-sub); margin-bottom: 10px; }
  ul { padding-left: 20px; margin-bottom: 6px; }
  li strong { color: var(--text-main); }
  .footer-nav { display: flex; justify-content: center; gap: 12px; flex-wrap: wrap; margin-top: 26px; }
  .btn-back {
    display: inline-block;
    background: var(--bg-surface);
    color: var(--primary);
    padding: 11px 20px;
    border-radius: 14px;
    text-decoration: none;
    font-weight: 700;
    font-size: 13.5px;
    border: 1px solid var(--border);
    transition: 0.2s;
  }
  .btn-back:hover { border-color: var(--primary); transform: translateY(-1px); }
"#;

pub fn render_privacy_policy() -> String {
    format!(
        r#"<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Chính sách Quyền riêng tư - Dorabox v5.0</title>
  <link rel="icon" href="https://doraboxcdn.zpiltk.io.vn/avatars/f1b9d3fc-6a20-4e56-8de5-7477c0c1a864/avatar.png">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&family=Quicksand:wght@600;700;800&display=swap" rel="stylesheet">
  <style>{styles}</style>
</head>
<body>
  <div class="page-wrap">
    <div class="hero">
      <div class="hero-top">
        <img src="https://doraboxcdn.zpiltk.io.vn/avatars/f1b9d3fc-6a20-4e56-8de5-7477c0c1a864/avatar.png" alt="Dorabox" class="logo-img">
        <div>
          <span class="badge-v5">DORABOX v5.0.0 • MINH BẠCH & BẢO MẬT</span>
          <h1>Chính sách & Quyền riêng tư</h1>
          <div class="date">Cập nhật: Tháng 12/2026 • Áp dụng toàn nền tảng Dorabox</div>
        </div>
      </div>
      <p style="margin-bottom:0">Dorabox trao toàn quyền kiểm soát quyền riêng tư cho bạn: tự do chụp màn hình trên Bảng tin và hồ sơ công khai, đồng thời kích hoạt khóa bảo vệ nghiêm ngặt tại Tin nhắn, Cuộc gọi và Trang cá nhân đang khóa.</p>
      <div class="pills">
        <span class="pill green">✓ Tự do chụp trên Bảng tin</span>
        <span class="pill blue">🔒 Khóa chụp trong Tin nhắn & Hồ sơ khóa</span>
        <span class="pill purple">🛡️ Mã hóa cuộc gọi P2P</span>
      </div>
    </div>

    <div class="card">
      <h2>1. Quy định Chụp & Quay Màn hình Thông minh (v5.0)</h2>
      <ul>
        <li><strong>Cho phép chụp màn hình mặc định:</strong> Bạn được chụp ảnh màn hình bình thường trên Bảng tin, Tìm kiếm, Thông báo, Cài đặt và Trang cá nhân công khai mà không cần xét duyệt.</li>
        <li><strong>Bảo vệ chặt chẽ khu vực riêng tư:</strong> Không gian Tin nhắn, Cuộc gọi thoại/video, Ảnh xem 1 lần và Trang cá nhân đang bật Khóa luôn tự động kích hoạt cơ chế bảo mật hệ thống (<code>FLAG_SECURE</code>).</li>
      </ul>
    </div>

    <div class="card">
      <h2>2. An toàn Nhắn tin, Cuộc gọi & Quyền Tiếp cận</h2>
      <ul>
        <li><strong>Thực thi tắt nhận tin nhắn tuyệt đối:</strong> Khi bạn tắt tùy chọn nhận tin nhắn, hệ thống chặn hoàn toàn mọi yêu cầu gửi tin mới ở cả ứng dụng lẫn cơ sở dữ liệu.</li>
        <li><strong>Mã hóa trực tiếp (P2P):</strong> Cuộc gọi thoại và video được truyền trực tiếp giữa hai thiết bị, không ghi âm hay lưu trữ trên máy chủ.</li>
      </ul>
    </div>

    <div class="card">
      <h2>3. Dữ liệu Thu thập & Quyền Xóa Tài khoản</h2>
      <ul>
        <li><strong>Không bán dữ liệu:</strong> Dorabox tuyệt đối không chia sẻ hay thương mại hóa thông tin cá nhân cho bên thứ ba.</li>
        <li><strong>Xóa vĩnh viễn:</strong> Bạn có quyền xóa tài khoản và toàn bộ dữ liệu bất kỳ lúc nào trong Cài đặt ứng dụng.</li>
      </ul>
    </div>

    <div class="footer-nav">
      <a href="/terms" class="btn-back">Điều khoản Dịch vụ</a>
      <a href="/" class="btn-back">← Quay lại Trang Chủ Dorabox</a>
    </div>
  </div>
</body>
</html>"#,
        styles = LEGAL_SHARED_STYLES
    )
}

pub fn render_terms_of_service() -> String {
    format!(
        r#"<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Điều khoản Dịch vụ - Dorabox v5.0</title>
  <link rel="icon" href="https://doraboxcdn.zpiltk.io.vn/avatars/f1b9d3fc-6a20-4e56-8de5-7477c0c1a864/avatar.png">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&family=Quicksand:wght@600;700;800&display=swap" rel="stylesheet">
  <style>{styles}</style>
</head>
<body>
  <div class="page-wrap">
    <div class="hero">
      <div class="hero-top">
        <img src="https://doraboxcdn.zpiltk.io.vn/avatars/f1b9d3fc-6a20-4e56-8de5-7477c0c1a864/avatar.png" alt="Dorabox" class="logo-img">
        <div>
          <span class="badge-v5">DORABOX v5.0.0 • TIÊU CHUẨN CỘNG ĐỒNG</span>
          <h1>Điều khoản Dịch vụ</h1>
          <div class="date">Cập nhật: Tháng 12/2026 • Áp dụng cho nền tảng Dorabox</div>
        </div>
      </div>
      <p style="margin-bottom:0">Khi sử dụng Dorabox, bạn đồng ý cùng cộng đồng xây dựng không gian chia sẻ văn minh, tôn trọng bản quyền nội dung và quyền riêng tư cá nhân.</p>
    </div>

    <div class="card">
      <h2>1. Chấp thuận Điều khoản</h2>
      <p>Bằng việc đăng ký tài khoản hoặc sử dụng phiên bản Dorabox hợp lệ hiện hành, bạn đồng ý tuân thủ toàn bộ quy chuẩn cộng đồng và quy định bảo mật dưới đây.</p>
    </div>

    <div class="card">
      <h2>2. Quy tắc Cộng đồng & Bản quyền</h2>
      <ul>
        <li>Không đăng tải nội dung khiêu dâm, bạo lực, lừa đảo hoặc kích động thù địch.</li>
        <li>Tôn trọng quyền sở hữu trí tuệ và các giới hạn riêng tư của người khác trên hệ thống.</li>
      </ul>
    </div>

    <div class="footer-nav">
      <a href="/privacy" class="btn-back">Chính sách Quyền riêng tư</a>
      <a href="/" class="btn-back">← Quay lại Trang Chủ Dorabox</a>
    </div>
  </div>
</body>
</html>"#,
        styles = LEGAL_SHARED_STYLES
    )
}
