(function () {
  "use strict";

  var root = document.documentElement;
  var header = document.querySelector(".site-header");
  var themeToggle = document.querySelector(".theme-toggle");
  var menuToggle = document.querySelector(".menu-toggle");
  var navLinks = document.getElementById("nav-links");
  var metaTheme = document.querySelector('meta[name="theme-color"]');

  function setTheme(theme, persist) {
    root.setAttribute("data-theme", theme);
    if (persist) {
      try {
        localStorage.setItem("dasep-theme", theme);
      } catch (e) {}
    }
    if (metaTheme) {
      metaTheme.setAttribute("content", theme === "dark" ? "#09090b" : "#ffffff");
    }
    if (themeToggle) {
      var next = theme === "dark" ? "浅色" : "深色";
      themeToggle.setAttribute("aria-label", "切换到" + next + "模式");
      themeToggle.setAttribute("aria-pressed", theme === "dark" ? "true" : "false");
    }
  }

  setTheme(root.getAttribute("data-theme") === "dark" ? "dark" : "light", false);

  if (themeToggle) {
    themeToggle.addEventListener("click", function () {
      var next = root.getAttribute("data-theme") === "dark" ? "light" : "dark";
      setTheme(next, true);
    });
  }

  function onScroll() {
    if (!header) return;
    header.classList.toggle("is-scrolled", window.scrollY > 8);
  }

  onScroll();
  window.addEventListener("scroll", onScroll, { passive: true });

  if (menuToggle && navLinks) {
    var closeMenu = function () {
      navLinks.classList.remove("is-open");
      menuToggle.setAttribute("aria-expanded", "false");
      menuToggle.setAttribute("aria-label", "打开导航菜单");
      document.body.classList.remove("is-locked");
    };

    menuToggle.addEventListener("click", function () {
      var isOpen = navLinks.classList.toggle("is-open");
      menuToggle.setAttribute("aria-expanded", isOpen ? "true" : "false");
      menuToggle.setAttribute("aria-label", isOpen ? "关闭导航菜单" : "打开导航菜单");
      document.body.classList.toggle("is-locked", isOpen);
    });

    navLinks.addEventListener("click", function (event) {
      if (event.target.closest("a")) closeMenu();
    });

    document.addEventListener("click", function (event) {
      if (!navLinks.classList.contains("is-open")) return;
      if (navLinks.contains(event.target) || menuToggle.contains(event.target)) return;
      closeMenu();
    });

    document.addEventListener("keydown", function (event) {
      if (event.key === "Escape" && navLinks.classList.contains("is-open")) {
        closeMenu();
        menuToggle.focus();
      }
    });

    window.addEventListener("resize", function () {
      if (window.innerWidth > 980) closeMenu();
    });
  }

  var revealItems = Array.prototype.slice.call(document.querySelectorAll(".reveal"));

  if (!("IntersectionObserver" in window)) {
    revealItems.forEach(function (item) {
      item.classList.add("is-visible");
    });
  } else {
    var revealObserver = new IntersectionObserver(
      function (entries) {
        entries.forEach(function (entry) {
          if (!entry.isIntersecting) return;
          var item = entry.target;
          var parent = item.parentElement;
          if (parent) {
            var siblings = Array.prototype.slice.call(parent.querySelectorAll(":scope > .reveal"));
            var index = siblings.indexOf(item);
            if (index >= 0) {
              item.style.setProperty("--reveal-delay", Math.min(index, 4) * 70 + "ms");
            }
          }
          item.classList.add("is-visible");
          revealObserver.unobserve(item);
        });
      },
      { rootMargin: "0px 0px -8% 0px", threshold: 0.08 }
    );

    revealItems.forEach(function (item) {
      revealObserver.observe(item);
    });
  }

  var navAnchors = Array.prototype.slice.call(document.querySelectorAll('#nav-links a[href^="#"]'));
  var sections = navAnchors
    .map(function (link) {
      var id = link.getAttribute("href").slice(1);
      return document.getElementById(id);
    })
    .filter(Boolean);

  if ("IntersectionObserver" in window && sections.length) {
    var navObserver = new IntersectionObserver(
      function (entries) {
        entries.forEach(function (entry) {
          if (!entry.isIntersecting) return;
          navAnchors.forEach(function (link) {
            var isActive = link.getAttribute("href") === "#" + entry.target.id;
            link.classList.toggle("is-active", isActive);
            if (isActive) {
              link.setAttribute("aria-current", "location");
            } else {
              link.removeAttribute("aria-current");
            }
          });
        });
      },
      { rootMargin: "-42% 0px -52% 0px", threshold: 0 }
    );

    sections.forEach(function (section) {
      navObserver.observe(section);
    });
  }

  var copyButton = document.querySelector(".copy-btn");
  if (copyButton) {
    copyButton.addEventListener("click", function () {
      var text = copyButton.getAttribute("data-copy") || "";
      var done = function () {
        copyButton.classList.add("is-copied");
        copyButton.setAttribute("aria-label", "已复制代码示例");
        window.setTimeout(function () {
          copyButton.classList.remove("is-copied");
          copyButton.setAttribute("aria-label", "复制代码示例");
        }, 1600);
      };

      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done, function () {});
      } else {
        var area = document.createElement("textarea");
        area.value = text;
        area.setAttribute("readonly", "");
        area.style.position = "fixed";
        area.style.opacity = "0";
        document.body.appendChild(area);
        area.select();
        try {
          document.execCommand("copy");
          done();
        } catch (e) {}
        document.body.removeChild(area);
      }
    });
  }

  var contactForm = document.getElementById("contact-form");
  if (contactForm) {
    var contactName = document.getElementById("contact-name");
    var contactPhone = document.getElementById("contact-phone");
    var contactNeed = document.getElementById("contact-need");
    var contactStatus = document.getElementById("contact-status");
    var defaultNote = contactStatus ? contactStatus.textContent : "";
    var statusTimer;

    var setFieldError = function (input, message) {
      var field = input.closest(".field");
      var error = document.getElementById("error-" + input.id.split("-")[1]);
      if (field) field.classList.add("has-error");
      input.setAttribute("aria-invalid", "true");
      if (error) error.textContent = message;
    };

    var clearFieldError = function (input) {
      var field = input.closest(".field");
      var error = document.getElementById("error-" + input.id.split("-")[1]);
      if (field) field.classList.remove("has-error");
      input.removeAttribute("aria-invalid");
      if (error) error.textContent = "";
    };

    var phoneValid = function (value) {
      var digits = value.replace(/[\s\-()]/g, "");
      return /^\+?\d{7,15}$/.test(digits);
    };

    [contactName, contactPhone, contactNeed].forEach(function (input) {
      input.addEventListener("input", function () {
        clearFieldError(input);
        if (contactStatus) {
          contactStatus.classList.remove("is-error", "is-success");
          contactStatus.textContent = defaultNote;
        }
      });
    });

    contactForm.addEventListener("submit", function (event) {
      event.preventDefault();
      var firstInvalid = null;

      [contactName, contactPhone, contactNeed].forEach(function (input) {
        clearFieldError(input);
      });

      if (!contactName.value.trim()) {
        setFieldError(contactName, "请填写你的称呼。");
        firstInvalid = firstInvalid || contactName;
      }
      if (!contactPhone.value.trim()) {
        setFieldError(contactPhone, "请填写联系电话。");
        firstInvalid = firstInvalid || contactPhone;
      } else if (!phoneValid(contactPhone.value.trim())) {
        setFieldError(contactPhone, "请填写有效的联系电话。");
        firstInvalid = firstInvalid || contactPhone;
      }
      if (contactNeed.value.trim().length < 5) {
        setFieldError(contactNeed, "请简单描述你的诉求（至少 5 个字）。");
        firstInvalid = firstInvalid || contactNeed;
      }

      if (firstInvalid) {
        if (contactStatus) {
          contactStatus.classList.remove("is-success");
          contactStatus.classList.add("is-error");
          contactStatus.textContent = "请补充完整信息后再提交。";
        }
        firstInvalid.focus();
        return;
      }

      if (contactStatus) {
        contactStatus.classList.remove("is-error");
        contactStatus.classList.add("is-success");
        contactStatus.textContent = "已收到你的诉求，我们会尽快与你联系。";
        window.clearTimeout(statusTimer);
        statusTimer = window.setTimeout(function () {
          contactStatus.classList.remove("is-success");
          contactStatus.textContent = defaultNote;
        }, 8000);
      }
      contactForm.reset();
    });
  }
})();
