import { useState } from "react";
import "./LoginPage.css";
import AppearanceControl from "../components/AppearanceControl.jsx";

function LoginPage({ onLoginSuccess, appearance = "system", onAppearanceChange }) {
    const [selectedRoleKey, setSelectedRoleKey] = useState("doctor");
    const [email, setEmail] = useState("dr.ananya@demo.mediscribe.local");
    const [password, setPassword] = useState("DemoPass@2026");
    const [showPassword, setShowPassword] = useState(false);
    const [loading, setLoading] = useState(false);
    const [errorMessage, setErrorMessage] = useState("");
    const [registerMode, setRegisterMode] = useState(false);
    const [regFullName, setRegFullName] = useState("");
    const [regPhone, setRegPhone] = useState("");
    const [regDob, setRegDob] = useState("");
    const [regGender, setRegGender] = useState("Female");
    const [regClaimCode, setRegClaimCode] = useState("");

    const roles = [
        {
            key: "doctor",
            name: "Doctor",
            description: "Manage consultations and prescriptions",
            icon: "🩺",
            demoEmail: "dr.ananya@demo.mediscribe.local",
            demoLabel: "Dr. Ananya Rao"
        },
        {
            key: "patient",
            name: "Patient",
            description: "Access your medical records",
            icon: "🧑‍⚕️",
            demoEmail: "aarav.patient@demo.mediscribe.local",
            demoLabel: "Aarav Sharma"
        },
        {
            key: "hospital_admin",
            name: "Hospital Admin",
            description: "Manage hospitals and medical staff",
            icon: "🏥",
            demoEmail: "admin.bengaluru@demo.mediscribe.local",
            demoLabel: "Priya Nair (Admin)"
        }
    ];

    function handleRoleSelection(roleObj) {
        setSelectedRoleKey(roleObj.key);
        setRegisterMode(false);
        setEmail(roleObj.demoEmail);
        setPassword("DemoPass@2026");
        setErrorMessage("");
    }

    async function handlePatientRegister(e) {
        e.preventDefault();
        setErrorMessage("");
        if (!regFullName.trim() || !email.trim() || password.length < 8) {
            setErrorMessage("Full name, email, and a password of at least 8 characters are required.");
            return;
        }
        if (!regClaimCode.trim() && (!regPhone.trim() || !regDob.trim() || !regGender.trim())) {
            setErrorMessage("Enter phone, date of birth, and gender (or a walk-in claim code).");
            return;
        }
        setLoading(true);
        try {
            const response = await fetch("/api/auth/register-patient", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                credentials: "include",
                body: JSON.stringify({
                    full_name: regFullName.trim(),
                    email: email.trim().toLowerCase(),
                    password,
                    phone: regPhone.trim(),
                    date_of_birth: regDob.trim(),
                    gender: regGender.trim(),
                    claim_code: regClaimCode.trim()
                })
            });
            const data = await response.json();
            if (!response.ok) {
                setErrorMessage(data.error || "Registration failed.");
                setLoading(false);
                return;
            }
            if (onLoginSuccess) onLoginSuccess(data.user);
        } catch {
            setErrorMessage("Network error: Could not reach the registration server.");
        } finally {
            setLoading(false);
        }
    }

    async function handleSubmit(e) {
        e.preventDefault();
        setErrorMessage("");

        // Basic client validation
        if (!email.trim()) {
            setErrorMessage("Please enter your email address.");
            return;
        }
        if (!password) {
            setErrorMessage("Please enter your password.");
            return;
        }

        setLoading(true);

        try {
            const response = await fetch("/api/auth/login", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json"
                },
                // Send only email and password — role is never trusted from frontend
                body: JSON.stringify({
                    email: email.trim().toLowerCase(),
                    password: password
                }),
                credentials: "include" // Receive and store the HttpOnly cookie
            });

            const data = await response.json();

            if (!response.ok) {
                setErrorMessage(data.error || "Login failed. Please check your credentials.");
                setLoading(false);
                return;
            }

            // Verify authenticated role against user's selected role
            const authRole = data.user?.role;
            if (authRole !== selectedRoleKey) {
                // Mismatched role selection: do not display the wrong dashboard
                const readableActual = roles.find((r) => r.key === authRole)?.name || authRole;
                const readableSelected = roles.find((r) => r.key === selectedRoleKey)?.name || selectedRoleKey;

                setErrorMessage(
                    `Account role mismatch: This account is registered as a ${readableActual}, not a ${readableSelected}. Please select ${readableActual} to continue.`
                );

                // Clear the cookie immediately so user is not left half-authenticated with wrong role
                await fetch("/api/auth/logout", {
                    method: "POST",
                    credentials: "include"
                });

                setLoading(false);
                return;
            }

            // Successful authentication with matching role
            if (onLoginSuccess) {
                onLoginSuccess(data.user);
            }
        } catch (err) {
            setErrorMessage("Network error: Could not reach the authentication server.");
        } finally {
            setLoading(false);
        }
    }

    const currentRole = roles.find((r) => r.key === selectedRoleKey) || roles[0];

    return (
        <main className="login-container">
            <section className="login-card">
                <div className="flex justify-end mb-2">
                    <AppearanceControl appearance={appearance} onChange={onAppearanceChange} compact />
                </div>
                <div className="brand-icon">✚</div>

                <h1>MediScribe AI</h1>

                <p className="subtitle">
                    Voice-First Medical Records &amp; Prescription Management
                </p>

                <h2>Select your account type</h2>

                <div className="role-list" role="radiogroup" aria-label="Account Type">
                    {roles.map((item) => (
                        <button
                            key={item.key}
                            type="button"
                            className={`role-button ${
                                selectedRoleKey === item.key ? "selected" : ""
                            }`}
                            onClick={() => handleRoleSelection(item)}
                        >
                            <span className="role-icon">
                                {item.icon}
                            </span>

                            <span className="role-details">
                                <strong>{item.name}</strong>
                                <small>{item.description}</small>
                            </span>

                            <span className="role-arrow">→</span>
                        </button>
                    ))}
                </div>

                {/* Login / Patient Registration Form */}
                <form className="login-form" onSubmit={registerMode && selectedRoleKey === "patient" ? handlePatientRegister : handleSubmit}>
                    <div className="form-header">
                        <h3>{registerMode && selectedRoleKey === "patient" ? "Register Patient Account" : `Sign In as ${currentRole.name}`}</h3>
                        {selectedRoleKey === "patient" ? (
                            <button
                                type="button"
                                className="demo-pill-btn"
                                onClick={() => {
                                    const next = !registerMode;
                                    setRegisterMode(next);
                                    setErrorMessage("");
                                    if (next) {
                                        setEmail("");
                                        setPassword("");
                                    } else {
                                        setEmail(currentRole.demoEmail);
                                        setPassword("DemoPass@2026");
                                    }
                                }}
                            >
                                {registerMode ? "Back to Sign In" : "Register New Patient"}
                            </button>
                        ) : (
                            <button
                                type="button"
                                className="demo-pill-btn"
                                onClick={() => {
                                    setEmail(currentRole.demoEmail);
                                    setPassword("DemoPass@2026");
                                    setErrorMessage("");
                                }}
                            >
                                Fill Demo ({currentRole.demoLabel})
                            </button>
                        )}
                    </div>

                    {selectedRoleKey === "patient" && !registerMode && (
                        <div style={{ marginBottom: "0.75rem", textAlign: "right" }}>
                            <button
                                type="button"
                                className="demo-pill-btn"
                                onClick={() => {
                                    setEmail(currentRole.demoEmail);
                                    setPassword("DemoPass@2026");
                                    setErrorMessage("");
                                }}
                            >
                                Fill Demo ({currentRole.demoLabel})
                            </button>
                        </div>
                    )}

                    {errorMessage && (
                        <div className="error-banner" role="alert">
                            {errorMessage}
                        </div>
                    )}

                    {registerMode && selectedRoleKey === "patient" && (
                        <>
                            <div className="form-group">
                                <label htmlFor="reg-fullname">Full Name</label>
                                <input
                                    id="reg-fullname"
                                    type="text"
                                    className="form-input"
                                    placeholder="Synthetic patient full name"
                                    value={regFullName}
                                    onChange={(e) => setRegFullName(e.target.value)}
                                    disabled={loading}
                                    required
                                />
                            </div>
                            <div className="form-group">
                                <label htmlFor="reg-claim">Walk-in Claim Code (Optional)</label>
                                <input
                                    id="reg-claim"
                                    type="text"
                                    className="form-input"
                                    placeholder="e.g. CLAIM1003 to claim walk-in record"
                                    value={regClaimCode}
                                    onChange={(e) => setRegClaimCode(e.target.value)}
                                    disabled={loading}
                                />
                            </div>
                            {!regClaimCode.trim() && (
                                <>
                                    <div className="form-group">
                                        <label htmlFor="reg-phone">Phone</label>
                                        <input
                                            id="reg-phone"
                                            type="text"
                                            className="form-input"
                                            placeholder="Synthetic phone number"
                                            value={regPhone}
                                            onChange={(e) => setRegPhone(e.target.value)}
                                            disabled={loading}
                                            required
                                        />
                                    </div>
                                    <div className="form-group">
                                        <label htmlFor="reg-dob">Date of Birth</label>
                                        <input
                                            id="reg-dob"
                                            type="date"
                                            className="form-input"
                                            value={regDob}
                                            onChange={(e) => setRegDob(e.target.value)}
                                            disabled={loading}
                                            required
                                        />
                                    </div>
                                    <div className="form-group">
                                        <label htmlFor="reg-gender">Gender</label>
                                        <select
                                            id="reg-gender"
                                            className="form-input"
                                            value={regGender}
                                            onChange={(e) => setRegGender(e.target.value)}
                                            disabled={loading}
                                        >
                                            <option value="Female">Female</option>
                                            <option value="Male">Male</option>
                                            <option value="Other">Other</option>
                                        </select>
                                    </div>
                                </>
                            )}
                        </>
                    )}

                    <div className="form-group">
                        <label htmlFor="login-email">Email Address</label>
                        <input
                            id="login-email"
                            type="email"
                            className="form-input"
                            placeholder="Enter your email"
                            value={email}
                            onChange={(e) => setEmail(e.target.value)}
                            disabled={loading}
                            autoComplete="username"
                            required
                        />
                    </div>

                    <div className="form-group">
                        <label htmlFor="login-password">Password</label>
                        <div className="password-input-wrapper">
                            <input
                                id="login-password"
                                type={showPassword ? "text" : "password"}
                                className="form-input password-input"
                                placeholder="Enter your password"
                                value={password}
                                onChange={(e) => setPassword(e.target.value)}
                                disabled={loading}
                                autoComplete="current-password"
                                required
                            />
                            <button
                                type="button"
                                className="toggle-password-btn"
                                onClick={() => setShowPassword(!showPassword)}
                                aria-label={showPassword ? "Hide password" : "Show password"}
                            >
                                {showPassword ? "Hide" : "Show"}
                            </button>
                        </div>
                    </div>

                    <button
                        type="submit"
                        className="submit-button"
                        disabled={loading}
                    >
                        {loading ? (
                            <span className="button-loading">
                                <span className="spinner"></span> {registerMode && selectedRoleKey === "patient" ? "Creating Account..." : "Signing In..."}
                            </span>
                        ) : (
                            registerMode && selectedRoleKey === "patient"
                                ? "Create Patient Account"
                                : `Sign In to ${currentRole.name} Portal`
                        )}
                    </button>
                </form>

                <footer>
                    <p>Secure healthcare. Smarter documentation.</p>
                    <small>Demo prototype · Synthetic data only · Zero API keys required</small>
                </footer>
            </section>
        </main>
    );
}

export default LoginPage;
