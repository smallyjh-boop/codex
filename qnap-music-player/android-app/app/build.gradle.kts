plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val musicVersion = rootDir.resolve("../VERSION").readText().trim()
fun number(version: String) = version.split('.').fold(0) { all, part -> all * 1000 + part.toInt() }

val makeOldPages by tasks.registering(Exec::class) {
    val tools = rootDir.resolve("../tools")
    inputs.dir(rootDir.resolve("../web"))
    inputs.file(tools.resolve("old-web.mjs"))
    outputs.dir(rootDir.resolve("build/old-web"))
    commandLine("sh", "-c", "([ -d node_modules ] || npm ci) && node old-web.mjs ../android-app/build/old-web/old")
    workingDir = tools
}
tasks.named("preBuild") { dependsOn(makeOldPages) }

android {
    namespace = "dev.qnapmusic.app"
    compileSdk = 35

    defaultConfig {
        applicationId = "dev.qnapmusic"
        minSdk = 26
        targetSdk = 35
        versionCode = number(musicVersion)
        versionName = musicVersion
    }

    // The screens are the web player itself, packed into the app.
    // "old" holds them for the browsers of e-readers, made by tools/old-web.mjs.
    sourceSets["main"].assets.srcDirs("../../web", "../build/old-web")

    buildTypes {
        release { // unsigned: the NAS signs it with its own key, see server/sign.go
            isMinifyEnabled = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }

    lint {
        // Play services bring an old Fragment library along, but no screen here uses fragments.
        disable += "InvalidFragmentVersionForActivityResult"
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    implementation(project(":core"))
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("com.google.android.gms:play-services-wearable:19.0.0")
}
